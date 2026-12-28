// Loading one registry file of a flipped folder (docs/design/threads-in-sqlite.md, section 4 (c2)): the bot or room
// records come from the file, their threads from rows. The file's hash is checked against the history, and evidence
// that the rows are older than the file stops the start, unless a person chose to go on with this database
// (`accepted`). Nothing here deletes a row or a file.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { nextOpenThread } from "../shared/wire.ts";
import { botSafetyPart, threadSafetyPart } from "./bot-safety-digest.ts";
import { newId } from "./contracts.ts";
import { keepUnacceptedCopy } from "./registry-aside.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import { acceptHash, flippedRecordText, hashFileText, readHistory, recordGeneration, storageProblem, type HeldOwner } from "./registry-flipped-io.ts";
import { bumpGeneration } from "./registry-flipped-open.ts";
import { ROW_KIND, type OwnerKind, type RowFile } from "./registry-rows.ts";
import { RegistryLoadError, rosterRecordOk } from "./registry-stop.ts";
import { persistedTask } from "./registry-store.ts";

export interface FlippedLoadContext {
  db: DatabaseSync;
  generation: number;
  /** What a person accepted of this database as it is (registry-generation.ts `for`): files saved after it (`records`),
   * an open conversation it does not hold (`threads`). Each covers only that kind of evidence. */
  accepted: { records: boolean; threads: boolean };
  pathOf(file: RowFile): string;
  log(line: string): void;
}

export interface FlippedLoad<T> {
  records: T[];
  /** What the rows hold of each owner the file names, by owner id, in file order. */
  held: Map<string, HeldOwner>;
  /** The file's text as read; null when there is no file (and no rows of its kind). */
  text: string | null;
  /** The file's content was not one this server wrote: a copy of it was kept. */
  unaccepted: boolean;
  /** The records must be written again (inline threads to drop, or a file older or newer than the rows). */
  rewrite: boolean;
  /** The rewrite needs the Store's own repair first (an active thread with no row is made again around its messages),
   * so it goes with the first save instead of at load. */
  waitsForRepair: boolean;
  /** Owners whose active thread was deleted: they point at another thread now, which their next save writes. */
  repointed: string[];
  generation: number;
}

type RawRecord = Record<string, unknown> & { id: string };
type Row = { thread_id: string; owner_id: string; seq: number; record: string; deleted_at: unknown };

function readRecords(file: RowFile, path: string, db: DatabaseSync): { text: string; records: unknown[] } | null {
  const name = basename(path);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const problem = storageProblem(error);
      throw new RegistryLoadError(problem === "db_damaged" || problem === "unexpected" ? "unexpected" : problem, `${name} could not be read (${(error as NodeJS.ErrnoException).code ?? "read error"})`);
    }
    if (!db.prepare("SELECT 1 FROM threads WHERE owner_kind = ? LIMIT 1").get(ROW_KIND[file])) return null;
    throw new RegistryLoadError("records_unreadable", `${name} is missing, while ${REGISTRY_DB} holds the conversations of what it listed`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (!Array.isArray(parsed)) throw new RegistryLoadError("records_unreadable", `${name} is damaged (it does not read as a whole list)`);
  // A record with no id, or a room with no memberIds, cannot be loaded or written back around: keeping the rest
  // would let the next save drop the records that do read. Stop like a torn file, with nothing changed.
  if (parsed.some((entry) => !rosterRecordOk(entry, file === "groups"))) {
    throw new RegistryLoadError("records_unreadable", `${name} is damaged (a record in it cannot be read)`);
  }
  return { text, records: parsed };
}

/** Threads written inside the file by an older release that have no row at all are added as rows (section 4 (c2), the
 * per-file table). A thread that has a row, live or deleted, keeps the row. Returns the generation afterwards. */
function importInlineThreads(ctx: FlippedLoadContext, kind: OwnerKind, records: readonly RawRecord[], tombstoned: ReadonlySet<string>): number {
  const { db } = ctx;
  const known = db.prepare("SELECT 1 FROM threads WHERE thread_id = ?");
  const lastSeq = db.prepare("SELECT COALESCE(MAX(seq), -1) AS m FROM threads WHERE owner_kind = ? AND owner_id = ?");
  const fresh: { id: string; owner: string; seq: number; text: string }[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (tombstoned.has(record.id) || !Array.isArray(record.tasks)) continue;
    let seq = Number((lastSeq.get(kind, record.id) as { m: number }).m) + 1;
    for (const task of record.tasks as unknown[]) {
      const id = (task as { threadId?: unknown } | null)?.threadId;
      if (typeof id !== "string" || !id || seen.has(id) || known.get(id)) continue;
      seen.add(id);
      fresh.push({ id, owner: record.id, seq: seq++, text: JSON.stringify(kind === "bot" ? persistedTask(task as never) : task) });
    }
  }
  if (!fresh.length) return ctx.generation;
  db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare("INSERT OR IGNORE INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
    for (const row of fresh) insert.run(row.id, kind, row.owner, row.seq, row.text);
    const generation = bumpGeneration(db, ctx.generation);
    db.exec("COMMIT");
    ctx.log(`thread rows: ${fresh.length} conversation${fresh.length === 1 ? "" : "s"} written inside the file by an older version had no row, and were added`);
    return generation;
  } catch (error) {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/**
 * Every check that can stop a start, for both files, with nothing written: each file reads as a list, no record is
 * newer than the database, and every open conversation a record names has a row (or is written inside a file an older
 * version left, from which the load adds it). The loads that follow make the same checks again as they go; this pass
 * is what makes "nothing was changed" true of a start that stops on the second file.
 */
export function checkFlippedFiles(ctx: FlippedLoadContext): void {
  for (const file of ["bots", "groups"] as const) {
    const { db } = ctx, kind = ROW_KIND[file], path = ctx.pathOf(file), name = basename(path);
    const read = readRecords(file, path, db);
    if (!read) continue;
    const records = read.records.filter((item): item is RawRecord => Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string");
    const newest = records.reduce((most, record) => Math.max(most, recordGeneration(record) ?? 0), 0);
    if (newest > ctx.generation && !ctx.accepted.records) {
      const gap = newest - ctx.generation;
      throw new RegistryLoadError("newer_record", `${name} was saved ${gap} change${gap === 1 ? "" : "s"} after the conversation database, so the database is an older copy`, gap);
    }
    if (ctx.accepted.threads) continue;
    const foreign = !readHistory(db, file).some((entry) => entry.hash === hashFileText(read.text));
    const tombstoned = new Set((db.prepare("SELECT id FROM tombstones WHERE kind = ?").all(kind) as { id: string }[]).map((row) => row.id));
    const row = db.prepare("SELECT 1 FROM threads WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?");
    const anyRow = db.prepare("SELECT 1 FROM threads WHERE thread_id = ?");
    for (const record of records) {
      if (tombstoned.has(record.id) || (file === "groups" && record.dm === true) || typeof record.threadId !== "string" || !record.threadId) continue;
      if (row.get(record.threadId, kind, record.id)) continue;
      const inside = foreign && Array.isArray(record.tasks) && (record.tasks as unknown[]).some((task) => (task as { threadId?: unknown } | null)?.threadId === record.threadId);
      if (inside && !anyRow.get(record.threadId)) continue;
      throw new RegistryLoadError("missing_active_thread", `${name} names an open conversation of "${String(record.name ?? record.id)}" that the conversation database does not hold, so the database is an older copy`);
    }
  }
}

export function loadFlippedFile<T extends { id: string }>(ctx: FlippedLoadContext, file: RowFile): FlippedLoad<T> {
  const { db } = ctx, kind = ROW_KIND[file], path = ctx.pathOf(file), name = basename(path);
  const read = readRecords(file, path, db);
  if (!read) return { records: [], held: new Map(), text: null, unaccepted: false, rewrite: false, waitsForRepair: false, repointed: [], generation: ctx.generation };
  const records = read.records.filter((item): item is RawRecord => Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string");

  let newest = 0;
  for (const record of records) newest = Math.max(newest, recordGeneration(record) ?? 0);
  const ahead = newest > ctx.generation;
  if (ahead && !ctx.accepted.records) {
    const gap = newest - ctx.generation;
    throw new RegistryLoadError("newer_record", `${name} was saved ${gap} change${gap === 1 ? "" : "s"} after the conversation database, so the database is an older copy`, gap);
  }

  const hash = hashFileText(read.text);
  const known = readHistory(db, file).some((entry) => entry.hash === hash);
  const inline = records.some((record) => Array.isArray(record.tasks));
  const tombstoned = new Set((db.prepare("SELECT id FROM tombstones WHERE kind = ?").all(kind) as { id: string }[]).map((row) => row.id));
  let generation = ctx.generation;
  if (inline && !known) generation = importInlineThreads(ctx, kind, records, tombstoned);

  const rows = db.prepare("SELECT thread_id, owner_id, seq, record, deleted_at FROM threads WHERE owner_kind = ? ORDER BY owner_id, seq").all(kind) as Row[];
  const live = new Map<string, Row[]>(), present = new Map<string, Map<string, boolean>>();
  for (const row of rows) {
    const deleted = row.deleted_at !== null && row.deleted_at !== undefined;
    let ids = present.get(row.owner_id);
    if (!ids) present.set(row.owner_id, ids = new Map());
    ids.set(row.thread_id, deleted);
    if (deleted) continue;
    const list = live.get(row.owner_id);
    if (list) list.push(row); else live.set(row.owner_id, [row]);
  }

  const out: T[] = [], held = new Map<string, HeldOwner>(), repointed: string[] = [];
  let missing = false;
  for (const record of records) {
    if (tombstoned.has(record.id) || held.has(record.id)) continue;
    const threadless = file === "groups" && record.dm === true;
    const text = flippedRecordText(file, record);
    const { threadsIn: _threadsIn, tasks: _tasks, ...rest } = record;
    if (threadless) {
      held.set(record.id, { ids: [], texts: [], seqs: [], record: text, threadless });
      out.push(rest as unknown as T);
      continue;
    }
    const mine = live.get(record.id) ?? [];
    const tasks = mine.map((row) => JSON.parse(row.record) as { threadId: string });
    const active = typeof record.threadId === "string" && record.threadId ? record.threadId : null;
    const state = active === null ? undefined : present.get(record.id)?.get(active);
    if (active !== null && state === undefined) {
      // Evidence 1: the record names an active thread the database has no row for at all.
      if (!ctx.accepted.threads) {
        throw new RegistryLoadError("missing_active_thread", `${name} names an open conversation of "${String(record.name ?? record.id)}" that the conversation database does not hold, so the database is an older copy`);
      }
      missing = true;
    } else if (active !== null && state === true) {
      // A person deleted the active thread and the file is from before that: the owner takes its next open thread.
      rest.threadId = (nextOpenThread(tasks as never[]) as { threadId: string } | undefined)?.threadId ?? tasks[0]?.threadId ?? newId();
      repointed.push(record.id);
    }
    held.set(record.id, { ids: mine.map((row) => row.thread_id), texts: mine.map((row) => row.record), seqs: mine.map((row) => row.seq), record: text, threadless,
      ...(file === "bots" ? { safety: { owner: botSafetyPart(record as never), threads: tasks.map((task) => threadSafetyPart(task as never)) } } : {}) });
    out.push({ ...rest, tasks } as unknown as T);
  }

  const unaccepted = !known;
  // A file with threads inside is kept as a copy before its records are written again without them, even when its
  // content is one this server wrote (a power cut that brought back the file from before the flip).
  const copy = !known || inline ? keepUnacceptedCopy(path, read.text) : null;
  if (!known) {
    ctx.log(`thread rows: ${name} is not a file this server wrote; its conversations come from ${REGISTRY_DB}, its other settings are taken from it${copy ? `, and a copy is kept at ${copy}` : ""}`);
    // Without inline threads the file is used as it is, so its content is the folder's accepted content from now on
    // (a later start makes no second copy, and a Cloud backup can match it).
    if (!inline && !ahead && !missing) acceptHash(db, file, hash);
  }
  return { records: out, held, text: read.text, unaccepted, rewrite: inline || ahead || missing, waitsForRepair: missing, repointed, generation };
}

/** Rows whose owner is in neither file and is not tombstoned: kept, never deleted, not loaded, and counted. */
export function countOrphanOwners(db: DatabaseSync, owners: ReadonlySet<string>): number {
  const tombstoned = new Set((db.prepare("SELECT kind, id FROM tombstones WHERE kind IN ('bot', 'group')").all() as { kind: string; id: string }[]).map((row) => `${row.kind}:${row.id}`));
  const inRows = db.prepare("SELECT DISTINCT owner_kind, owner_id FROM threads").all() as { owner_kind: string; owner_id: string }[];
  return inRows.filter((row) => !owners.has(`${row.owner_kind}:${row.owner_id}`) && !tombstoned.has(`${row.owner_kind}:${row.owner_id}`)).length;
}
