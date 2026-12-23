// The verifier of stage (b) (docs/design/threads-in-sqlite.md, section 4 (b)): in the background, the thread rows are
// compared with memory, slice by slice, keyset-paged on (owner_kind, owner_id, seq), each slice read and compared in one
// synchronous step of at most 5 ms, one slice per event-loop turn. It counts what it compared and what differed, never
// more. A row that a save named and has not written yet, or of an owner whose last row write failed, is skipped: it is
// expected to differ until the next flush. While unflipped, an owner whose rows differ is written again from memory,
// flip_blocked is set and the clean streak starts over, and a whole pass of bots.json is asked for so the file catches up
// with what no save named.
// It runs from timers, never inside a synchronous batch; while a stretch opened by beginSaves is still open, the slice
// waits a turn and the wait is counted. It does not flush waiting "later" saves (that would move when bots.json is
// written): their threads are named, so they are skipped until written.
import { performance } from "node:perf_hooks";
import type { StatementSync } from "node:sqlite";

import { serializeOwnerSliced, type OwnerPersistence, type OwnerText } from "./bots-text.ts";
import { recordRegistryVerifyPass } from "./registry-history.ts";
import { ROW_KIND, type OwnerKind, type RowFile, type RowRegistry } from "./registry-rows.ts";
import { savesOpen } from "./save-batch.ts";

type Owner = { id: string; tasks?: ({ threadId?: unknown } | null | undefined)[] | null };

export interface VerifySources {
  /** Memory as it is now: the live lists. */
  memory(file: RowFile): readonly Owner[];
  /** An owner missing from memory was deleted. False while a roster file is unreadable and memory holds its empty
   * fallback: the whole pass is skipped then, or it reads as every owner deleted and their rows are repaired away. */
  authoritative(file: RowFile): boolean;
  persistence(file: RowFile): OwnerPersistence<Owner, unknown>;
  /** A save named this owner (any of it), or this thread, since the file was last written. */
  pending(file: RowFile, ownerId: string, threadId?: string): boolean;
  /** The file's owners' texts as last written, or undefined. */
  latest(file: RowFile): readonly OwnerText[] | undefined;
  /** A verifier repair wrote rows from memory: the file should catch up (a whole pass of bots.json). */
  wholePass(file: RowFile): void;
}

export interface VerifyCounts {
  passes: number;
  rowsCompared: number;
  mismatches: number;
  missing: number;
  extra: number;
  order: number;
  duplicates: number;
  repaired: number;
  /** Rows skipped because a save named them and had not written them yet, or their owner's last row write failed. */
  skippedRows: number;
  /** Slices that waited a turn for an open batch of saves. */
  waits: number;
  lastPassAt: number | null;
  lastCleanAt: number | null;
  cleanStreak: number;
  passMs: number;
  /** The longest single synchronous step of a pass (a slice, or its end with any repairs), in ms. */
  longestStepMs: number;
  /** Passes that stopped on an error. */
  errors: number;
}

type Row = { thread_id: string; owner_kind: OwnerKind; owner_id: string; seq: number; record: string };
type OwnerCheck = { seen: Set<string>; lastIndex: number; bad: boolean; ordered: boolean };
type Pass = { cursor: [string, string, number]; owners: Map<string, OwnerCheck>; index: Map<string, { list: unknown[]; length: number; at: Map<string, number> }>; started: number; spent: number; counts: { compared: number; mismatches: number; missing: number; extra: number; order: number } };

const FILE_OF: Record<OwnerKind, RowFile> = { bot: "bots", group: "groups" };
/** No thread has this id: asking whether it is named answers whether the whole owner is. */
const WHOLE_OWNER = "\u0000whole owner";
const SLICE_ROWS = 100;

export class RowVerifier {
  private readonly rows: RowRegistry;
  private readonly sources: VerifySources;
  private readonly sliceMs: number;
  private readonly everyMs: number;
  private readonly dataDir: string | undefined;
  private readonly version: string;
  private readonly log: (line: string) => void;
  private pass: Pass | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private statement: StatementSync | null = null;
  private statementDb: object | null = null;
  private stopped = false;
  readonly counts: VerifyCounts = { passes: 0, rowsCompared: 0, mismatches: 0, missing: 0, extra: 0, order: 0, duplicates: 0, repaired: 0, skippedRows: 0, waits: 0, lastPassAt: null, lastCleanAt: null, cleanStreak: 0, passMs: 0, longestStepMs: 0, errors: 0 };

  constructor(rows: RowRegistry, sources: VerifySources, options: { sliceMs?: number; everyMs?: number; dataDir?: string; version?: string; log?: (line: string) => void } = {}) {
    this.rows = rows;
    this.sources = sources;
    this.sliceMs = options.sliceMs ?? 5;
    this.everyMs = options.everyMs ?? 30 * 60_000;
    this.dataDir = options.dataDir;
    this.version = options.version ?? "";
    this.log = options.log ?? ((line) => console.warn(line));
  }

  /** Starts a pass in the next turn (unless one runs), and a pass every `everyMs` after it ends. */
  start(): void {
    this.stopped = false;
    if (this.pass) return;
    this.begin();
    setImmediate(() => this.step());
  }

  stop(): void {
    this.stopped = true;
    this.pass = null;
    this.statement = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A whole pass at once (tests, and the doctor): the slices run back to back. */
  runPass(): VerifyCounts {
    this.rows.finishWork();
    this.begin();
    while (this.pass && this.slice()) { /* next slice */ }
    this.rows.finishWork(); // its repairs
    return this.counts;
  }

  private begin(): void {
    this.statement = null;
    this.pass = { cursor: ["", "", Number.MIN_SAFE_INTEGER], owners: new Map(), index: new Map(), started: Date.now(), spent: 0, counts: { compared: 0, mismatches: 0, missing: 0, extra: 0, order: 0 } };
  }

  private step(): void {
    if (this.stopped || !this.pass) return;
    // An open batch of saves, or sliced work of the rows (a repair, a rebuild), waits a turn.
    if (savesOpen() || this.rows.busy) { this.counts.waits++; setImmediate(() => this.step()); return; }
    let more = false;
    try {
      more = this.slice();
    } catch (error) {
      // From a timer, a throw would be an uncaught exception: the pass ends, is counted, and the next one is tried later.
      this.pass = null;
      this.counts.errors++;
      this.log(`thread rows: a verifier pass stopped (${error instanceof Error ? error.message : String(error)}); the next one runs as planned`);
      if (!this.stopped) { this.timer = setTimeout(() => this.start(), this.everyMs); this.timer.unref?.(); }
      return;
    }
    if (more) setImmediate(() => this.step());
  }

  /** One slice: rows read and compared until the slice's time is spent. False when the pass ended. */
  private slice(): boolean {
    const pass = this.pass!, db = this.rows.database;
    if (!db || !this.sources.authoritative("bots") || !this.sources.authoritative("groups")) { this.endEarly(); return false; }
    // A statement prepared on a connection the rows have since closed and opened again is prepared afresh.
    if (this.statementDb !== db) { this.statement = null; this.statementDb = db; }
    const at = performance.now(), deadline = at + this.sliceMs;
    this.statement ??= db.prepare(`SELECT thread_id, owner_kind, owner_id, seq, record FROM threads WHERE (owner_kind, owner_id, seq) > (?, ?, ?) ORDER BY owner_kind, owner_id, seq LIMIT ${SLICE_ROWS}`);
    const memory = { bots: owners(this.sources.memory("bots")), groups: owners(this.sources.memory("groups")) };
    const latest = { bots: texts(this.sources.latest("bots")), groups: texts(this.sources.latest("groups")) };
    do {
      let rows: Row[];
      try { rows = this.statement.all(...pass.cursor) as Row[]; } catch { this.statement = null; this.endEarly(); return false; }
      if (!rows.length) {
        this.finish(memory);
        const spent = performance.now() - at;
        pass.spent += spent;
        this.counts.passMs = Math.round(pass.spent * 10) / 10;
        this.counts.longestStepMs = Math.max(this.counts.longestStepMs, Math.round(spent * 10) / 10);
        return false;
      }
      for (const row of rows) {
        pass.cursor = [row.owner_kind, row.owner_id, row.seq];
        this.compare(row, memory[FILE_OF[row.owner_kind]], latest[FILE_OF[row.owner_kind]]);
      }
    } while (performance.now() < deadline);
    const spent = performance.now() - at;
    pass.spent += spent;
    this.counts.longestStepMs = Math.max(this.counts.longestStepMs, Math.round(spent * 10) / 10);
    return true;
  }

  private compare(row: Row, memory: Map<string, Owner>, latest: Map<string, OwnerText>): void {
    const pass = this.pass!, file = FILE_OF[row.owner_kind], key = `${row.owner_kind}:${row.owner_id}`;
    const owner = memory.get(row.owner_id);
    let check = pass.owners.get(key);
    if (!check) pass.owners.set(key, check = { seen: new Set(), lastIndex: -1, bad: false, ordered: true });
    if (this.pending(file, row.owner_id, latest, row.thread_id)) { check.seen.add(row.thread_id); this.counts.skippedRows++; return; }
    if (!owner) { pass.counts.extra++; check.bad = true; return; }
    const index = this.indexOf(pass, key, owner, row.thread_id);
    if (index < 0) { pass.counts.extra++; check.bad = true; return; }
    check.seen.add(row.thread_id);
    pass.counts.compared++;
    const text = JSON.stringify(this.sources.persistence(file).task(owner.tasks![index])) ?? "null";
    if (text !== row.record) { pass.counts.mismatches++; check.bad = true; }
    if (index < check.lastIndex && check.ordered) { pass.counts.order++; check.ordered = false; check.bad = true; }
    check.lastIndex = index;
  }

  /** A pass that could not go on (the rows closed or stopped, a read failed) ends, and the next is planned as usual:
   * the verifier never stops for good. */
  private endEarly(): void {
    this.pass = null;
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), this.everyMs);
    this.timer.unref?.();
  }

  /** The owner's rows may differ from memory now: a save named it (or the thread) and has not written, or its last row
   * write failed (what the rows hold is not the file's last text). */
  private pending(file: RowFile, ownerId: string, latest: Map<string, OwnerText>, threadId?: string): boolean {
    if (this.sources.pending(file, ownerId, threadId)) return true;
    const held = this.rows.held.get(`${ROW_KIND[file]}:${ownerId}`), text = latest.get(ownerId);
    return held !== undefined && text !== undefined && held.source !== text && held.base !== text;
  }

  /** Where `threadId` is in the owner's list (first occurrence), or -1. */
  private indexOf(pass: Pass, key: string, owner: Owner, threadId: string): number {
    const list = owner.tasks ?? [];
    let index = pass.index.get(key);
    const build = () => {
      const at = new Map<string, number>();
      for (let i = 0; i < list.length; i++) { const id = list[i]?.threadId; if (typeof id === "string" && !at.has(id)) at.set(id, i); }
      pass.index.set(key, index = { list, length: list.length, at });
    };
    if (!index || index.list !== list || index.length !== list.length) build();
    let found = index!.at.get(threadId);
    if (found !== undefined && list[found]?.threadId !== threadId) { build(); found = index!.at.get(threadId); }
    return found ?? -1;
  }

  private finish(memory: { bots: Map<string, Owner>; groups: Map<string, Owner> }): void {
    const pass = this.pass!;
    this.pass = null;
    const ids = new Map<string, number>();
    const repairs: { file: RowFile; owner: Owner | undefined; id: string }[] = [];
    for (const file of ["bots", "groups"] as const) {
      for (const owner of memory[file].values()) for (const id of new Set((owner.tasks ?? []).map((task) => task?.threadId))) if (typeof id === "string") ids.set(id, (ids.get(id) ?? 0) + 1);
    }
    for (const file of ["bots", "groups"] as const) {
      const latest = texts(this.sources.latest(file)), kind = ROW_KIND[file];
      for (const owner of memory[file].values()) {
        const key = `${kind}:${owner.id}`, check = pass.owners.get(key);
        // Pending is decided per thread below, as compare() does: one named thread (a message just landed on it) must
        // not keep a drift on another thread from being repaired. Only a whole-owner name, or rows still owed, skips it.
        if (this.pending(file, owner.id, latest, WHOLE_OWNER)) continue;
        let missing = 0;
        const counted = new Set<string>();
        for (const task of owner.tasks ?? []) {
          const id = task?.threadId;
          if (typeof id !== "string" || counted.has(id)) continue;
          counted.add(id);
          // A thread id in two owners has one row (the last owner written): counted as a duplicate, never as missing,
          // so the owners' repairs do not take the row from each other every pass.
          if (!check?.seen.has(id) && !this.sources.pending(file, owner.id, id) && ids.get(id) === 1) missing++;
        }
        pass.counts.missing += missing;
        if (missing || check?.bad) repairs.push({ file, owner, id: owner.id });
      }
      for (const [key, check] of pass.owners) {
        if (!key.startsWith(`${kind}:`)) continue;
        const id = key.slice(kind.length + 1);
        if (!memory[file].has(id) && check.bad) repairs.push({ file, owner: undefined, id });
      }
    }
    const duplicates = [...ids.values()].filter((count) => count > 1).length;
    const c = pass.counts, differed = c.mismatches + c.missing + c.extra + c.order;
    this.counts.passes++;
    this.counts.rowsCompared += c.compared;
    this.counts.mismatches += c.mismatches;
    this.counts.missing += c.missing;
    this.counts.extra += c.extra;
    this.counts.order += c.order;
    this.counts.duplicates = duplicates;
    this.counts.lastPassAt = Date.now();
    if (differed) {
      this.counts.cleanStreak = 0;
      this.log(`thread rows: the verifier found ${c.mismatches} different, ${c.missing} missing, ${c.extra} extra and ${c.order} out-of-order rows; rewriting ${repairs.length} owner(s) from memory`);
    } else {
      this.counts.cleanStreak++;
      this.counts.lastCleanAt = Date.now();
    }
    this.persist(differed, { compared: c.compared, mismatches: c.mismatches, missing: c.missing, extra: c.extra, order: c.order, listOrder: 0 });
    // Each repair is sliced work of the rows (registry-rows.ts): the owner serialized from memory and its rows read and
    // written a step at a time, in one transaction.
    for (const repair of repairs) this.repair(repair.file, repair.owner, repair.id);
    if (!this.stopped) {
      this.timer = setTimeout(() => this.start(), this.everyMs);
      this.timer.unref?.();
    }
  }

  /** Writes the owner's rows again from memory (or removes them, for an owner memory no longer has), as sliced work. */
  private repair(file: RowFile, owner: Owner | undefined, id: string): void {
    const persistence = this.sources.persistence(file);
    this.rows.repair(ROW_KIND[file], id, function* () { return owner ? yield* serializeOwnerSliced(owner, persistence) : null; }, () => texts(this.sources.latest(file)).get(id), (error) => {
      if (error) { this.log(`thread rows: a repair failed (${error instanceof Error ? error.message : String(error)}); the next pass tries again`); return; }
      this.counts.repaired++;
      if (file === "bots") this.sources.wholePass("bots");
    });
  }

  /** Persists verify counts in registry_meta and records the pass (and authoritative flipBlocked) in registry-history.json. */
  private persist(differed: number, passCounts: { compared: number; mismatches: number; missing: number; extra: number; order: number; listOrder: number }): void {
    if (this.dataDir) {
      recordRegistryVerifyPass(this.dataDir, { version: this.version, differed, counts: passCounts });
    }
    if (!this.rows.database) return;
    const meta: [string, string][] = [["verify", JSON.stringify({ passes: this.counts.passes, rowsCompared: this.counts.rowsCompared, mismatches: this.counts.mismatches, repaired: this.counts.repaired, permissionRepairs: 0, lastCleanAt: this.counts.lastCleanAt, cleanStreak: this.counts.cleanStreak })]];
    try { this.rows.commit([], meta); } catch {}
  }
}

function owners(list: readonly Owner[]): Map<string, Owner> {
  const map = new Map<string, Owner>();
  for (const owner of list) if (owner && typeof owner.id === "string" && !map.has(owner.id)) map.set(owner.id, owner);
  return map;
}

function texts(list: readonly OwnerText[] | undefined): Map<string, OwnerText> {
  const map = new Map<string, OwnerText>();
  for (const owner of list ?? []) if (!map.has(owner.id)) map.set(owner.id, owner);
  return map;
}
