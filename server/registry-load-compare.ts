// Load-compare at start (docs/design/threads-in-sqlite.md, section 4 (c1)):
// Runs in 5 ms slices right after registry.db opens and BEFORE any rebuild/backfill runs. Compares the JSON as read at
// load (before Store repairs/saves) against the rows in registry.db as they were at open, including the `threads_list`
// query order (`deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL ORDER BY order_at DESC, seq`).
//
// Classification:
// - `"skipped"`: database has not completed initial backfill yet (or no JSON files exist to compare).
// - `"behind"`: stored `identity.<file>` differs from the loaded JSON's folded identity (normal after an unclean stop;
//   flagged if the previous stop was clean).
// - `"clean"`: stored identities match AND every thread's exact record text, seq order, count, and `threads_list` query
//   order match.
// - `"wrong"`: stored identities match, yet rows/texts/order/count/`threads_list` differ! The caller records `"wrong"`,
//   sets `flipBlocked` in registry-history.json, and rebuilds the differing files from JSON.
import type { DatabaseSync } from "node:sqlite";

import type { OwnerText, Sliced } from "./bots-text.ts";
import { emptyLoadCompareCounts, type LoadCompareCounts, type LoadCompareResult } from "./registry-history.ts";
import { ROW_KIND, type FileTexts, type RowFile } from "./registry-rows.ts";

export interface LoadCompareOutcome {
  result: LoadCompareResult;
  counts: LoadCompareCounts;
  /** Files whose rows disagreed with JSON under a matching stored identity (must be rebuilt). */
  wrongFiles: RowFile[];
}

type DbRow = { row: number; thread_id: string; seq: number; record: string };

/** Rows read or parsed between two yields: a bot with thousands of threads is compared in as many short steps. */
const ROWS_PER_STEP = 200;

/** Computes the exact thread_id order SQLite's `threads_list` index returns for one owner from its raw JSON tasks. */
function* expectedActiveListOrder(owner: OwnerText): Sliced<string[]> {
  const tasks = owner.tasks ?? [];
  const ids = owner.ids ?? [];
  const active: { id: string; orderAt: unknown; seq: number }[] = [];
  const seen = new Set<string>();
  for (let seq = 0; seq < tasks.length; seq++) {
    if (seq > 0 && seq % ROWS_PER_STEP === 0) yield;
    const raw = tasks[seq]!;
    const id = ids[seq];
    if (typeof id !== "string" || seen.has(id)) continue;
    seen.add(id);
    let parsed: Record<string, unknown> | null = null;
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed) continue;
    // Matches virtual columns in server/registry-db.ts:
    // deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL
    if (parsed.deletedAt !== undefined && parsed.deletedAt !== null) continue;
    if (parsed.archivedAt !== undefined && parsed.archivedAt !== null) continue;
    if (parsed.routineRunId !== undefined && parsed.routineRunId !== null) continue;
    const orderAt = parsed.lastThreadOrderAt !== undefined && parsed.lastThreadOrderAt !== null
      ? parsed.lastThreadOrderAt
      : (parsed.createdAt !== undefined ? parsed.createdAt : null);
    active.push({ id, orderAt, seq });
  }
  active.sort((a, b) => compareSqliteDesc(a.orderAt, b.orderAt) || a.seq - b.seq);
  return active.map((entry) => entry.id);
}

/** Matches SQLite's storage-class comparison for `ORDER BY order_at DESC`:
 * NULL < REAL/INTEGER < TEXT (so DESC puts TEXT first, then numeric descending, then NULL last). */
function sqliteStorageRank(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number" || typeof value === "boolean") return 1;
  if (typeof value === "string") return 2;
  return 3;
}

function compareSqliteDesc(a: unknown, b: unknown): number {
  const ra = sqliteStorageRank(a), rb = sqliteStorageRank(b);
  if (ra !== rb) return rb - ra;
  if (ra === 0) return 0;
  if (ra === 1) {
    const na = typeof a === "boolean" ? (a ? 1 : 0) : (a as number);
    const nb = typeof b === "boolean" ? (b ? 1 : 0) : (b as number);
    return nb - na;
  }
  if (ra === 2) {
    const sa = a as string, sb = b as string;
    return sa === sb ? 0 : sa > sb ? -1 : 1;
  }
  return 0;
}

/** Runs sliced load-compare against `db` BEFORE any rebuild. Never modifies `db`. */
export function* loadCompareSliced(
  db: DatabaseSync,
  loaded: Partial<Record<RowFile, FileTexts | undefined>>,
  storedIdentities: Partial<Record<RowFile, string | undefined>>,
  backfillDone: boolean,
): Sliced<LoadCompareOutcome> {
  const counts = emptyLoadCompareCounts();
  if (!backfillDone) return { result: "skipped", counts, wrongFiles: [] };

  const files = (["bots", "groups"] as const).filter((f) => loaded[f] !== undefined);
  if (!files.length) return { result: "skipped", counts, wrongFiles: [] };

  // Step 1: check stored identities. If any loaded file's identity differs from what the DB last committed, the DB is
  // `"behind"` (expected after an unclean stop; flagged by registry-history if the previous stop was clean).
  const matchedFiles: RowFile[] = [];
  let anyBehind = false;
  for (const file of files) {
    const expected = loaded[file]!.identity;
    const stored = storedIdentities[file];
    if (stored === expected) matchedFiles.push(file);
    else anyBehind = true;
  }
  if (anyBehind && !matchedFiles.length) {
    return { result: "behind", counts, wrongFiles: [] };
  }

  // Step 2: for every file whose stored identity matches the loaded JSON, verify every row, seq order, count, AND
  // `threads_list` query order in slices.
  const selectOwnerRows = db.prepare("SELECT rowid AS row, thread_id, seq, record FROM threads WHERE owner_kind = ? AND owner_id = ? AND (seq, rowid) > (?, ?) ORDER BY seq, rowid LIMIT ?");
  const selectOwnerIds = db.prepare("SELECT DISTINCT owner_id FROM threads WHERE owner_kind = ?");
  const selectThreadsList = db.prepare(
    "SELECT thread_id FROM threads WHERE owner_kind = ? AND owner_id = ? AND deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL ORDER BY order_at DESC, seq LIMIT ? OFFSET ?",
  );
  // Nothing writes these rows between two pages: flushes wait until this job has ended.
  function* ownerPages(kind: string, ownerId: string): Generator<DbRow[], void, void> {
    let last: [number, number] = [Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
    for (;;) {
      const page = selectOwnerRows.all(kind, ownerId, ...last, ROWS_PER_STEP) as DbRow[];
      if (page.length) yield page;
      if (page.length < ROWS_PER_STEP) return;
      last = [page.at(-1)!.seq, page.at(-1)!.row];
    }
  }

  // Check if any threadId appears in multiple owners in the JSON (matches RowVerifier's duplicate tolerance).
  const globalIdCounts = new Map<string, number>();
  for (const file of files) {
    for (const owner of loaded[file]!.owners) {
      for (const id of new Set(owner.ids ?? [])) {
        if (typeof id === "string") globalIdCounts.set(id, (globalIdCounts.get(id) ?? 0) + 1);
      }
    }
  }

  const wrongFiles: RowFile[] = [];

  for (const file of matchedFiles) {
    const kind = ROW_KIND[file];
    const owners = loaded[file]!.owners;
    const jsonOwnerIds = new Set(owners.map((o) => o.id));
    let fileWrong = false;

    for (const owner of owners) {
      const expectedTasks: { id: string; text: string }[] = [];
      const seenJson = new Set<string>();
      const tasks = owner.tasks ?? [];
      const ids = owner.ids ?? [];
      for (let i = 0; i < tasks.length; i++) {
        const id = ids[i];
        if (typeof id !== "string" || seenJson.has(id)) continue;
        seenJson.add(id);
        expectedTasks.push({ id, text: tasks[i]! });
      }

      const expectedIndex = new Map<string, number>();
      for (let i = 0; i < expectedTasks.length; i++) expectedIndex.set(expectedTasks[i]!.id, i);

      const seenDb = new Set<string>();
      let lastIndex = -1;
      let ordered = true;
      for (const page of ownerPages(kind, owner.id)) {
        for (const row of page) {
          const idx = expectedIndex.get(row.thread_id);
          if (idx === undefined) {
            counts.extra++;
            fileWrong = true;
            continue;
          }
          seenDb.add(row.thread_id);
          counts.compared++;
          if (row.record !== expectedTasks[idx]!.text) {
            counts.mismatches++;
            fileWrong = true;
          }
          if (idx < lastIndex && ordered) {
            counts.order++;
            ordered = false;
            fileWrong = true;
          }
          lastIndex = idx;
        }
        yield;
      }

      for (const task of expectedTasks) {
        if (!seenDb.has(task.id) && globalIdCounts.get(task.id) === 1) {
          counts.missing++;
          fileWrong = true;
        }
      }

      // Check `threads_list` index query order against expected active non-archived non-routine order.
      // Only compare when there are no cross-owner duplicate threadIds on this owner.
      const hasDup = expectedTasks.some((t) => (globalIdCounts.get(t.id) ?? 0) > 1);
      if (!hasDup) {
        const expectedList = yield* expectedActiveListOrder(owner);
        const actualList: string[] = [];
        for (let page = ROWS_PER_STEP; page === ROWS_PER_STEP;) {
          const rows = selectThreadsList.all(kind, owner.id, ROWS_PER_STEP, actualList.length) as { thread_id: string }[];
          for (const row of rows) actualList.push(row.thread_id);
          page = rows.length;
          yield;
        }
        if (expectedList.length !== actualList.length || expectedList.some((id, idx) => actualList[idx] !== id)) {
          counts.listOrder++;
          fileWrong = true;
        }
      }

      yield;
    }

    // Check for extra owners present in DB that do not exist in the loaded JSON.
    const dbOwners = selectOwnerIds.all(kind) as { owner_id: string }[];
    for (const { owner_id } of dbOwners) {
      if (!jsonOwnerIds.has(owner_id)) {
        for (const page of ownerPages(kind, owner_id)) { counts.extra += page.length; yield; }
        fileWrong = true;
        yield;
      }
    }

    if (fileWrong) wrongFiles.push(file);
  }

  if (wrongFiles.length > 0) return { result: "wrong", counts, wrongFiles };
  if (anyBehind) return { result: "behind", counts, wrongFiles: [] };
  return { result: "clean", counts, wrongFiles: [] };
}
