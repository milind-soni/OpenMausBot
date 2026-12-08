// The thread rows of stage (b)/(c1) (docs/design/threads-in-sqlite.md, section 4 (b) & 4 (c1)): after each successful
// write of bots.json or groups.json, the threads whose text changed are written to registry.db, from exactly the strings
// the file was built from, with the file's identity (a hash folded from its owners' hashes, bots-text.ts): one
// transaction per turn of the event loop for every write of that turn (registry-dual.ts coalesces them), never before
// the writes. The JSON stays the only truth while unflipped: a row write that fails never throws to the save that wrote
// the file. It is counted and logged, the stored identity no longer matches the file, and the next flush writes what is
// still owed (the rows' own record of what they hold, `held`, moves only when a commit succeeds).
// Every discard or rebuild path asks `mayDiscardRows(dataDir)` before moving aside, clearing, or deleting rows from
// registry.db, so no stage-(b) path can ever touch a flipped folder's rows.
import { statSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";

import { performance } from "node:perf_hooks";

import type { OwnerText, Sliced } from "./bots-text.ts";
import { damagedDatabase, moveDamagedRegistryDb, openRegistryDb, RegistryDbVersionError, registryDbPath, removeRegistryDb, sqliteReason } from "./registry-db.ts";
import { loadCompareSliced, type LoadCompareOutcome } from "./registry-load-compare.ts";
import { mayDiscardRows } from "./registry-state.ts";

export type RowFile = "bots" | "groups";
export type OwnerKind = "bot" | "group";
export const ROW_KIND: Record<RowFile, OwnerKind> = { bots: "bot", groups: "group" };
const FILES: readonly RowFile[] = ["bots", "groups"];

/** What the file holds now: its owners' texts (from its last write, or from the text read at load) and its identity. */
export type FileTexts = { owners: readonly OwnerText[]; identity: string };

export interface RowSources {
  /** The file's texts now, worked out in slices; undefined when nothing readable was loaded and nothing written since
   * (its rows are kept). */
  file(file: RowFile): Sliced<FileTexts | undefined>;
  /** The file's texts as originally read at load (before any Store repairs or saves). Used for load-compare at start. */
  initialFile?(file: RowFile): Sliced<FileTexts | undefined>;
  /** False when the file could not be read at load: its owners' rows are never deleted for being absent. */
  parsed(file: RowFile): boolean;
}

/** What the rows hold of one owner: the texts they were written from, and each thread's seq (undefined: no row, for an
 * entry that is not a thread or a repeated id). `base`: the file's text at a verifier repair, which wrote rows from
 * memory instead; a flush leaves the owner alone while the file still has that text. */
export type Held = { source: OwnerText; seqs: (number | undefined)[]; base?: OwnerText };

type Op =
  | { op: "upsert"; id: string; kind: OwnerKind; owner: string; seq: number; record: string }
  | { op: "seq"; id: string; kind: OwnerKind; owner: string; seq: number }
  | { op: "delete"; id: string; kind: OwnerKind; owner: string }
  | { op: "deleteOwner"; kind: OwnerKind; owner: string }
  | { op: "clear" };

/** Test seam for failures SQLite has no file-level hook for (server/testing/registry-faults.ts covers the JSON). */
export const rowFaults = {
  /** The next commit's step that throws, once. */
  failNext: null as null | "begin" | "write" | "commit",
  /** The SQLite code the injected failure carries: 13 (SQLITE_FULL) by default, 11 (SQLITE_CORRUPT) for a damaged file. */
  errcode: 13,
  /** Runs just before COMMIT (a crash test kills the process here). */
  beforeCommit: null as null | (() => void),
};

/** How often a flush looks whether registry.db is still the file it opened: SQLite goes on writing to a deleted file. */
const FILE_RECHECK_MS = 1_000;
const CHECKPOINT_EVERY_MS = 30_000;
const CHECKPOINT_ABOVE = 1024 * 1024;
const CHECKPOINT_FORCE_AT = 16 * 1024 * 1024;
const IDLE_MS = 1_000;

export type RowState = "waiting" | "ready" | "rebuilding" | "off" | "failed" | "closed";

export interface RowCounts {
  state: RowState;
  reason?: string;
  rows: number;
  commits: number;
  writeFailures: number;
  /** A row write failed and the stored identity does not match the file until a flush succeeds. */
  stale: boolean;
  checkpoints: number;
  rebuilds: number;
  backfill: { state: "none" | "done"; rows: number; ms: number; at: number | null };
  duplicates: number;
  /** The longest slice of start-up or repair work so far, in ms. */
  longestSliceMs: number;
}

type HeldRows = { ids: readonly (string | undefined)[]; texts: readonly string[] | undefined; seqs: readonly (number | undefined)[] };

/**
 * The ops that turn what the rows hold of one owner (`held`; `texts` undefined: trusted to equal `next` where the ids
 * match) into `next`, and the seqs after them. Seqs keep the list order: kept rows keep theirs, a prefix counts down from
 * the first kept row, a suffix up from the last, a deletion leaves a gap, and any other change of order numbers the
 * owner again. A repeated thread id has no row of its own (the first occurrence is the row, as taskIn answers).
 */
export function plan(kind: OwnerKind, ownerId: string, held: HeldRows | undefined, next: OwnerText, ops: Op[], counts: { duplicates: number }): (number | undefined)[] {
  const ids = next.ids ?? [], texts = next.tasks ?? [];
  const seqs: (number | undefined)[] = [];
  const was: HeldRows = held ?? { ids: [], texts: [], seqs: [] };
  const changed = (i: number, at: number) => was.texts !== undefined && texts[i] !== was.texts[at];
  // The same threads in the same places: only changed texts are written.
  if (ids.length === was.ids.length && ids.every((id, i) => id === was.ids[i])) {
    for (let i = 0; i < ids.length; i++) {
      seqs[i] = was.seqs[i];
      if (ids[i] !== undefined && seqs[i] !== undefined && changed(i, i)) ops.push({ op: "upsert", id: ids[i]!, kind, owner: ownerId, seq: seqs[i]!, record: texts[i]! });
    }
    if (held) return seqs;
  }
  if (held && shifted(was, ids, texts, kind, ownerId, ops, seqs, changed)) return seqs;
  const before = new Map<string, number>();
  for (let i = 0; i < was.ids.length; i++) if (was.ids[i] !== undefined && was.seqs[i] !== undefined && !before.has(was.ids[i]!)) before.set(was.ids[i]!, i);
  const firsts = new Set<string>(), first: boolean[] = ids.map(() => false), kept: number[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id === undefined) continue;
    if (firsts.has(id)) { counts.duplicates++; continue; }
    firsts.add(id);
    first[i] = true;
    if (before.has(id)) kept.push(i);
  }
  let inOrder = kept.length > 0;
  for (let k = 1; inOrder && k < kept.length; k++) if (before.get(ids[kept[k]!]!)! <= before.get(ids[kept[k - 1]!]!)!) inOrder = false;
  // ...and no new thread between the first and the last kept one.
  for (let i = kept[0] ?? 0; inOrder && i <= kept.at(-1)!; i++) if (first[i] && !before.has(ids[i]!)) inOrder = false;
  const lo = inOrder ? was.seqs[before.get(ids[kept[0]!]!)!]! : 0, hi = inOrder ? was.seqs[before.get(ids[kept.at(-1)!]!)!]! : 0;
  for (let i = 0; i < ids.length; i++) {
    if (!first[i]) { seqs[i] = undefined; continue; }
    const id = ids[i]!, at = before.get(id);
    const seq = !inOrder ? i : at !== undefined ? was.seqs[at]! : i < kept[0]! ? lo - (kept[0]! - i) : hi + (i - kept.at(-1)!);
    seqs[i] = seq;
    if (at === undefined || changed(i, at)) ops.push({ op: "upsert", id, kind, owner: ownerId, seq, record: texts[i]! });
    else if (was.seqs[at] !== seq) ops.push({ op: "seq", id, kind, owner: ownerId, seq });
  }
  for (const [id] of before) if (!firsts.has(id)) ops.push({ op: "delete", id, kind, owner: ownerId });
  return seqs;
}

/** The common changes of a list without the general path's map of every id (2-3 ms at 11,168 threads): a few threads
 * prepended (a new thread, a fork), appended, or one run of threads deleted, everything else in place. Only for a held
 * list with no repeated id. Fills `ops` and `seqs` and returns true when one of them applies. */
function shifted(was: HeldRows, ids: readonly (string | undefined)[], texts: readonly string[], kind: OwnerKind, ownerId: string, ops: Op[], seqs: (number | undefined)[], changed: (i: number, at: number) => boolean): boolean {
  const n = ids.length, m = was.ids.length;
  if (n === m) return false;
  // Clean: a seq for exactly the entries that are threads (a repeated id has none).
  let lo: number | undefined, hi: number | undefined;
  for (let j = 0; j < m; j++) {
    if ((was.ids[j] === undefined) !== (was.seqs[j] === undefined)) return false;
    if (was.seqs[j] !== undefined) { lo ??= was.seqs[j]; hi = was.seqs[j]; }
  }
  const absent = (added: readonly (string | undefined)[]) => {
    if (added.some((id) => id === undefined) || new Set(added).size !== added.length) return false;
    for (const id of was.ids) if (id !== undefined && added.includes(id)) return false;
    return true;
  };
  const keep = (i: number, j: number) => {
    seqs[i] = was.seqs[j];
    if (ids[i] !== undefined && changed(i, j)) ops.push({ op: "upsert", id: ids[i]!, kind, owner: ownerId, seq: seqs[i]!, record: texts[i]! });
  };
  if (n > m && n - m <= 4) {
    const k = n - m;
    let prepend = lo !== undefined, append = hi !== undefined;
    for (let j = 0; j < m && (prepend || append); j++) {
      if (ids[k + j] !== was.ids[j]) prepend = false;
      if (ids[j] !== was.ids[j]) append = false;
    }
    if (prepend && absent(ids.slice(0, k))) {
      for (let i = 0; i < k; i++) { seqs[i] = lo! - (k - i); ops.push({ op: "upsert", id: ids[i]!, kind, owner: ownerId, seq: seqs[i]!, record: texts[i]! }); }
      for (let j = 0; j < m; j++) keep(k + j, j);
      return true;
    }
    if (append && absent(ids.slice(m))) {
      for (let j = 0; j < m; j++) keep(j, j);
      for (let i = m; i < n; i++) { seqs[i] = hi! + (i - m + 1); ops.push({ op: "upsert", id: ids[i]!, kind, owner: ownerId, seq: seqs[i]!, record: texts[i]! }); }
      return true;
    }
    return false;
  }
  if (n < m) {
    const d = m - n;
    let at = 0;
    while (at < n && ids[at] === was.ids[at]) at++;
    for (let i = at; i < n; i++) if (ids[i] !== was.ids[i + d]) return false;
    for (let i = 0; i < at; i++) keep(i, i);
    for (let i = at; i < n; i++) keep(i, i + d);
    for (let j = at; j < at + d; j++) if (was.ids[j] !== undefined) ops.push({ op: "delete", id: was.ids[j]!, kind, owner: ownerId });
    return true;
  }
  return false;
}

type Statements = Record<"upsert" | "seq" | "delete" | "deleteOwner" | "meta", StatementSync>;

/** One file's part of a flush: its owners' texts as last written, and their identity (computed only when needed). */
export type FlushEntry = { file: RowFile; owners: readonly OwnerText[]; identityOf: () => string };

/** What a flush did: committed (or had nothing to do), or deferred because the rows are starting, rebuilding or a job
 * holds the database (`onSettled` runs when that ends, and the caller flushes again), or skipped (off, failed). */
export type FlushResult = "done" | "deferred" | "skipped";

/** How long one slice of start-up or repair work may run before it yields the event loop. */
export const SLICE_MS = 5;
const PAGE_ROWS = 500;
const OPS_PER_STEP = 100;
/** Rows per commit in a backfill or rebuild. */
const COMMIT_EVERY = 200;

export class RowRegistry {
  private readonly dataDir: string;
  private readonly sources: RowSources;
  private readonly version: string;
  private readonly log: (line: string) => void;
  private db: DatabaseSync | null = null;
  private statements: Statements | null = null;
  private ino: number | null | undefined = null;
  private checkedAt = 0;
  private lastCommitAt = 0;
  private commitsSinceSizeCheck = 0;
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private failing = false;
  private state: RowState = "waiting";
  private reason: string | undefined;
  /** Sliced work (the start, a rebuild, a repair), one at a time; while one runs, flushes are deferred. */
  private job: { work: Sliced<void>; label: string } | null = null;
  private readonly queue: { work: () => Sliced<void>; label: string }[] = [];
  private pumping = false;
  private sinceCommit = 0;
  private retries = 0;
  private lastLogged: string | undefined;
  /** What the rows hold, per owner ("bot:<id>" / "group:<id>"). */
  readonly held = new Map<string, Held>();
  /** The identity each file's rows were last committed with. */
  private readonly committed: Partial<Record<RowFile, string>> = {};
  private readonly staleFiles = new Set<RowFile>();
  private readonly counts = { commits: 0, writeFailures: 0, checkpoints: 0, rebuilds: 0, duplicates: 0, longestSliceMs: 0 };
  private backfill: RowCounts["backfill"] = { state: "none", rows: 0, ms: 0, at: null };
  /** Runs once the rows are ready after a start or rebuild (the verifier's first pass). */
  onReady: (() => void) | null = null;
  /** Runs whenever deferred flushes may go on (a job ended): the caller flushes what it still owes. */
  onSettled: (() => void) | null = null;
  /** Runs once at start when load-compare finishes (before any rebuild or backfill modifies registry.db). */
  onLoadCompare: ((outcome: LoadCompareOutcome) => void) | null = null;
  private loadCompareRan = false;
  private loadCompareOutcome: LoadCompareOutcome | null = null;

  constructor(dataDir: string, sources: RowSources, options: { version: string; log?: (line: string) => void }) {
    this.dataDir = dataDir;
    this.sources = sources;
    this.version = options.version;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  get ready(): boolean { return this.state === "ready"; }
  /** The database for reads (the verifier), while ready and no job holds it. */
  get database(): DatabaseSync | null { return this.state === "ready" && !this.busy ? this.db : null; }
  get busy(): boolean { return this.job !== null || this.queue.length > 0; }
  get lastLoadCompare(): LoadCompareOutcome | null { return this.loadCompareOutcome; }

  /** Opens the rows and makes them match the files (a backfill the first time), in slices of at most SLICE_MS after this
   * returns. Runs once after the server listens; never throws. */
  start(): void {
    if (this.state === "ready" || this.state === "off" || this.state === "rebuilding") return;
    this.state = "rebuilding";
    try {
      this.open();
    } catch (error) {
      if (error instanceof RegistryDbVersionError) { this.stop("off", error.message); return; }
      this.stop("failed", `registry.db could not be opened (${sqliteReason(error)})`);
      return;
    }
    this.enqueue("rebuild", () => this.rebuild());
  }

  /** Runs whatever sliced work is waiting to its end, now, in slices of `sliceMs` back to back (tests and the bench;
   * a finite slice is measured as the server's would be). */
  finishWork(sliceMs = Number.POSITIVE_INFINITY): void {
    while (this.job || this.queue.length) this.slice(sliceMs);
  }

  /** After successful writes of the files: the rows of every owner whose text changed, and the files' identities, in
   * one transaction. Never throws. */
  flush(entries: readonly FlushEntry[]): FlushResult {
    if (this.state === "closed") { this.scheduleStart(); return "deferred"; }
    if (this.state === "rebuilding" || this.state === "waiting" || this.job) return "deferred";
    if (this.state !== "ready") return "skipped";
    if (!this.sameFile()) return "deferred";
    const ops: Op[] = [], next = new Map<string, Held | null>(), meta: [string, string][] = [];
    const counts = { duplicates: 0 };
    let discardAllowed: boolean | undefined;
    for (const { file, owners, identityOf } of entries) {
      const kind = ROW_KIND[file], seen = new Set<string>();
      for (const owner of owners) {
        const key = `${kind}:${owner.id}`;
        if (seen.has(key)) continue; // a repeated owner id: its first record is the one the store reads
        seen.add(key);
        const held = this.held.get(key);
        if (held && (held.source === owner || held.base === owner)) continue;
        next.set(key, { source: owner, seqs: plan(kind, owner.id, held && { ids: held.source.ids ?? [], texts: held.source.tasks ?? [], seqs: held.seqs }, owner, ops, counts) });
      }
      for (const key of this.held.keys()) {
        if (!key.startsWith(`${kind}:`) || seen.has(key)) continue;
        // Path 5 of section 4 (c1): never delete rows of an owner missing from the file unless mayDiscardRows agrees.
        discardAllowed ??= mayDiscardRows(this.dataDir);
        if (!discardAllowed) continue;
        ops.push({ op: "deleteOwner", kind, owner: key.slice(kind.length + 1) });
        next.set(key, null);
      }
      const identity = identityOf();
      if (this.committed[file] !== identity) meta.push([`identity.${file}`, identity]);
    }
    if (ops.length || meta.length) {
      try {
        this.commit(ops, meta);
      } catch (error) {
        for (const { file } of entries) this.staleFiles.add(file);
        this.failed(error, "flush");
        return "done";
      }
    }
    this.apply(next);
    for (const [key, value] of meta) this.committed[key.slice("identity.".length) as RowFile] = value;
    for (const { file } of entries) this.staleFiles.delete(file);
    this.counts.duplicates = Math.max(this.counts.duplicates, counts.duplicates);
    return "done";
  }

  /** Something outside a commit threw during a flush (a bug, or the file system): counted and logged like a failed
   * commit, and the files' rows stay owed (`held` did not move). */
  unexpected(files: readonly RowFile[], error: unknown): void {
    for (const file of files) this.staleFiles.add(file);
    this.failed(error, "flush");
  }

  /** Writes an owner's rows again from memory (`text`, made in slices by the caller), after the verifier found them
   * different: rows may run ahead of the file until its next whole pass. Queued as sliced work: the database's rows
   * of the owner are read a page at a time and the writes go in steps, in one transaction. */
  repair(kind: OwnerKind, id: string, text: () => Sliced<OwnerText | null>, base: () => OwnerText | undefined, done?: (error?: unknown) => void): void {
    this.enqueue(`repair of ${kind} ${id}`, () => this.repairWork(kind, id, text, base, done));
  }

  /** Stops for good, quietly (a newer Store took over the folder). */
  retire(): void {
    this.close();
    this.state = "off";
    this.reason = "retired";
  }

  /** Lets go of the database (the maintenance flush, shutdown); any sliced work is dropped (an open transaction rolls
   * back). The next flush starts the rows again, checking them against the files, since a restore may have replaced
   * both. */
  close(): void {
    this.job = null;
    this.queue.length = 0;
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    if (this.db) {
      try { if (this.db.isTransaction) this.db.exec("ROLLBACK"); } catch {}
      // PASSIVE never waits: a reader holding a read transaction (the Cloud stage's snapshot) must not hold up the
      // maintenance flush or shutdown. What it cannot copy back now, the next open's checkpoints do.
      try { this.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); this.counts.checkpoints++; } catch {}
      try { this.db.close(); } catch {}
    }
    this.db = null;
    this.statements = null;
    this.held.clear();
    if (this.state !== "off") this.state = "closed";
  }

  snapshot(): RowCounts {
    let rows = 0;
    for (const held of this.held.values()) for (const seq of held.seqs) if (seq !== undefined) rows++;
    return { state: this.state, ...(this.reason ? { reason: this.reason } : {}), rows, ...this.counts, stale: this.staleFiles.size > 0 || this.state === "failed", backfill: { ...this.backfill } };
  }

  /** One transaction: the ops, then the meta rows. Throws (after a rollback) when any step fails. */
  commit(ops: readonly Op[], meta: readonly (readonly [string, string])[]): void {
    this.begin();
    try {
      this.run(ops);
      this.end(meta);
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** A read of the rows' meta value, parsed; undefined when absent or unreadable. */
  meta<T>(key: string): T | undefined {
    const row = this.db?.prepare("SELECT value FROM registry_meta WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.value) as T; } catch { return row.value as T; }
  }

  private fault(step: "begin" | "write" | "commit"): void {
    if (rowFaults.failNext !== step) return;
    rowFaults.failNext = null;
    throw Object.assign(new Error(`injected row write failure at ${step}`), { code: "ERR_SQLITE_ERROR", errcode: rowFaults.errcode, errstr: rowFaults.errcode === 11 ? "database disk image is malformed" : "database or disk is full" });
  }

  private begin(): void {
    this.fault("begin");
    this.db!.exec("BEGIN IMMEDIATE");
  }

  private run(ops: readonly Op[]): void {
    const s = this.statements!;
    this.fault("write");
    for (const op of ops) {
      if (op.op === "upsert") s.upsert.run(op.id, op.kind, op.owner, op.seq, op.record);
      else if (op.op === "seq") s.seq.run(op.seq, op.id, op.kind, op.owner);
      else if (op.op === "delete") s.delete.run(op.id, op.kind, op.owner);
      else if (op.op === "deleteOwner") s.deleteOwner.run(op.kind, op.owner);
      else this.db!.exec("DELETE FROM threads");
    }
  }

  private end(meta: readonly (readonly [string, string])[]): void {
    for (const [key, value] of meta) this.statements!.meta.run(key, value);
    rowFaults.beforeCommit?.();
    this.fault("commit");
    this.db!.exec("COMMIT");
    this.counts.commits++;
    this.lastCommitAt = Date.now();
    if (this.failing) { this.failing = false; this.log("thread rows: writing again"); }
    if (++this.commitsSinceSizeCheck >= 64) { this.commitsSinceSizeCheck = 0; if (this.walSize() >= CHECKPOINT_FORCE_AT) setImmediate(() => this.checkpoint(true)); }
  }

  private rollback(): void {
    try { if (this.db?.isTransaction) this.db.exec("ROLLBACK"); } catch {}
  }

  /** Ops run a step at a time inside an open transaction (begun by the caller). With `chunked`, the transaction is
   * committed and begun again every COMMIT_EVERY ops, so no COMMIT (one step that cannot be sliced) writes much: the
   * caller's last commit carries what makes the whole valid (the backfill marker and the identities). */
  private *runSliced(ops: readonly Op[], chunked = false): Sliced<void> {
    for (let at = 0; at < ops.length; at += OPS_PER_STEP) {
      this.run(ops.slice(at, at + OPS_PER_STEP));
      this.sinceCommit += Math.min(OPS_PER_STEP, ops.length - at);
      if (chunked && this.sinceCommit >= COMMIT_EVERY) { this.end([]); this.sinceCommit = 0; yield; this.begin(); }
      else if (at + OPS_PER_STEP < ops.length) yield;
    }
  }

  private enqueue(label: string, work: () => Sliced<void>): void {
    this.queue.push({ label, work });
    this.pump();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    setImmediate(() => {
      this.pumping = false;
      if (!this.job && !this.queue.length) return;
      this.slice(SLICE_MS);
      if (this.job || this.queue.length) this.pump();
    });
  }

  /** Runs sliced work for about `budget` ms. */
  private slice(budget: number): void {
    const started = performance.now();
    while (performance.now() - started < budget) {
      if (!this.job) {
        const next = this.queue.shift();
        if (!next) break;
        this.job = { label: next.label, work: next.work() };
      }
      const job = this.job;
      let finished = false;
      try {
        finished = job.work.next().done === true;
      } catch (error) {
        this.rollback();
        this.job = null;
        this.failed(error, job.label === "rebuild" ? "rebuild" : "repair");
        break;
      }
      if (finished && this.job === job) { this.job = null; this.onSettled?.(); }
    }
    if (budget !== Number.POSITIVE_INFINITY) this.counts.longestSliceMs = Math.max(this.counts.longestSliceMs, Math.round((performance.now() - started) * 10) / 10);
  }

  private open(): void {
    let db: DatabaseSync;
    try {
      db = openRegistryDb(this.dataDir);
    } catch (error) {
      if (!damagedDatabase(error)) throw error;
      // Path 1 of section 4 (c1): only move aside and rebuild a damaged file when mayDiscardRows confirms the JSON holds
      // every thread and the folder is not flipped.
      if (!mayDiscardRows(this.dataDir)) {
        this.log(`thread rows: registry.db is damaged (${sqliteReason(error)}), but mayDiscardRows refused; leaving the file alone`);
        throw error;
      }
      this.log(`thread rows: registry.db is damaged (${sqliteReason(error)}); moving it aside and making it again from bots.json and groups.json`);
      moveDamagedRegistryDb(this.dataDir);
      db = openRegistryDb(this.dataDir);
    }
    this.db = db;
    this.statements = {
      upsert: db.prepare("INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id, seq = excluded.seq, record = excluded.record"),
      seq: db.prepare("UPDATE threads SET seq = ? WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?"),
      delete: db.prepare("DELETE FROM threads WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?"),
      deleteOwner: db.prepare("DELETE FROM threads WHERE owner_kind = ? AND owner_id = ?"),
      meta: db.prepare("INSERT INTO registry_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    };
    this.ino = this.fileIno();
    this.checkedAt = Date.now();
    this.checkpointTimer ??= setInterval(() => this.checkpoint(false), CHECKPOINT_EVERY_MS);
    this.checkpointTimer.unref?.();
  }

  /**
   * Makes the rows match the files, in slices: the files' texts and identities (from their last write, or the text read
   * at load, scanned), what the database holds (a page at a time; without the records of a file whose stored identity
   * matches, which are trusted), then a backfill (every row deleted and written) or each owner's diff, committed every
   * few hundred rows so no single COMMIT is long, and last the identities and the backfill marker. A crash before that
   * last commit leaves no marker (a backfill starts over) or an identity that does not match the file (a rebuild runs
   * again): the same outcome as one transaction. Saves meanwhile are deferred and flushed right after (onSettled), so
   * nothing they wrote is missed.
   */
  private *rebuild(): Sliced<void> {
    const started = Date.now();
    // Path 4 of section 4 (c1): never clear or rebuild a database whose layout/state says the rows are not disposable.
    const layout = this.meta<string>("layout");
    if ((layout !== undefined && layout !== "json") || !mayDiscardRows(this.dataDir)) {
      this.stop("off", "refused to rebuild or discard rows in a flipped folder");
      return;
    }
    const texts: Partial<Record<RowFile, FileTexts>> = {};
    for (const file of FILES) { const one = yield* this.sources.file(file); if (one) texts[file] = one; }
    const backfill = this.meta<{ state?: string }>("backfill");
    const fresh = backfill?.state !== "done";
    const wrongFiles = new Set<RowFile>();
    if (!this.loadCompareRan && this.db) {
      this.loadCompareRan = true;
      const initial: Partial<Record<RowFile, FileTexts | undefined>> = {};
      for (const file of FILES) {
        const loader = this.sources.initialFile ?? this.sources.file;
        const one = yield* loader(file);
        if (one) initial[file] = one;
      }
      const storedIdentities: Partial<Record<RowFile, string | undefined>> = {
        bots: this.meta<string>("identity.bots"),
        groups: this.meta<string>("identity.groups"),
      };
      const outcome = yield* loadCompareSliced(this.db, initial, storedIdentities, !fresh);
      this.loadCompareOutcome = outcome;
      for (const file of outcome.wrongFiles) wrongFiles.add(file);
      if (outcome.result === "wrong") {
        this.log(
          `thread rows: load-compare found wrong rows under matching identity (${outcome.counts.mismatches} different, ${outcome.counts.missing} missing, ${outcome.counts.extra} extra, ${outcome.counts.order} order, ${outcome.counts.listOrder} listOrder); blocking flip and rebuilding`,
        );
      }
      this.onLoadCompare?.(outcome);
    }
    if (fresh && !mayDiscardRows(this.dataDir)) {
      this.stop("off", "refused to clear threads table in a flipped folder");
      return;
    }
    const trusted = (file: RowFile) => !fresh && !wrongFiles.has(file) && texts[file] !== undefined && this.meta<string>(`identity.${file}`) === texts[file]!.identity;
    const total = FILES.reduce((sum, file) => sum + (texts[file]?.owners.reduce((n, owner) => n + (owner.tasks?.length ?? 0), 0) ?? 0), 0);
    this.counts.duplicates = 0;
    const held = fresh ? new Map<string, HeldRows>() : yield* this.readHeld(FILES.filter((file) => !trusted(file)).map((file) => ROW_KIND[file]));
    const next = new Map<string, Held | null>();
    this.begin();
    this.sinceCommit = 0;
    if (fresh) this.run([{ op: "clear" }]);
    for (const file of FILES) {
      const kind = ROW_KIND[file];
      for (const owner of texts[file]?.owners ?? []) {
        const key = `${kind}:${owner.id}`;
        if (next.has(key)) continue;
        const ops: Op[] = [];
        next.set(key, { source: owner, seqs: plan(kind, owner.id, fresh ? undefined : held.get(key), owner, ops, this.counts) });
        held.delete(key);
        if (ops.length > OPS_PER_STEP) yield;
        yield* this.runSliced(ops, true);
        yield;
      }
    }
    // Path 5 of section 4 (c1): rows of owners in neither file go only when both files were read and mayDiscardRows agrees.
    if (!fresh && held.size > 0 && this.sources.parsed("bots") && this.sources.parsed("groups") && mayDiscardRows(this.dataDir)) {
      const ops: Op[] = [];
      for (const key of held.keys()) {
        const [kind, ...rest] = key.split(":");
        ops.push({ op: "deleteOwner", kind: kind as OwnerKind, owner: rest.join(":") });
        next.set(key, null);
      }
      yield* this.runSliced(ops, true);
    }
    const meta: [string, string][] = [["backfill", JSON.stringify({ state: "done", rows: total, at: Date.now(), by: this.version })], ["written_by", this.version], ["layout", "json"]];
    for (const file of FILES) if (texts[file]) meta.push([`identity.${file}`, texts[file]!.identity]);
    this.end(meta);
    this.apply(next);
    for (const file of FILES) if (texts[file]) { this.committed[file] = texts[file]!.identity; this.staleFiles.delete(file); }
    this.backfill = { state: "done", rows: total, ms: Date.now() - started, at: Date.now() };
    this.counts.rebuilds++;
    this.state = "ready";
    this.reason = undefined;
    this.retries = 0;
    this.lastLogged = undefined;
    this.onReady?.();
  }

  private *repairWork(kind: OwnerKind, id: string, makeText: () => Sliced<OwnerText | null>, base: () => OwnerText | undefined, done?: (error?: unknown) => void): Sliced<void> {
    if (this.state !== "ready") { done?.(new Error("the rows are not ready")); return; }
    try {
      // The file's text of the owner when the repair begins: the repair serializes memory over several turns, and a save
      // may change the file meanwhile.
      const startBase = base();
      // null: memory no longer has the owner, so its rows go (only when mayDiscardRows allows it).
      const text = yield* makeText();
      // Path 6 of section 4 (c1): verifier repair must never delete an owner's rows when mayDiscardRows says no.
      if (!text && !mayDiscardRows(this.dataDir)) {
        done?.();
        return;
      }
      const key = `${kind}:${id}`;
      const rows = (yield* this.readHeld([kind], key)).get(key) ?? { ids: [], texts: [], seqs: [] };
      const ops: Op[] = [];
      const seqs = text ? plan(kind, id, rows, text, ops, { duplicates: 0 }) : [];
      if (!text) ops.push({ op: "deleteOwner", kind, owner: id });
      this.begin();
      yield* this.runSliced(ops);
      this.end([]);
      // `base` lets a flush leave the owner alone while the file still has the text it had when the rows were written
      // from memory. If a save changed the file during the repair, no base: the next flush diffs the file's new text
      // against what the repair wrote, so a row is never left behind the file under a matching identity.
      const fileText = base();
      if (text) this.held.set(key, { source: text, seqs, ...(fileText && fileText === startBase ? { base: fileText } : {}) });
      else this.held.delete(key);
      done?.();
    } catch (error) {
      done?.(error);
      throw error;
    }
  }

  /** What the database holds of each owner of these kinds (ids, texts or undefined when not asked for, seqs, in seq
   * order), a page at a time; `only` limits it to one owner. */
  private *readHeld(withText: readonly OwnerKind[], only?: string): Sliced<Map<string, HeldRows & { ids: string[]; seqs: number[] }>> {
    const held = new Map<string, HeldRows & { ids: string[]; seqs: number[]; texts: string[] | undefined }>();
    for (const kind of ["bot", "group"] as const) {
      if (only && !only.startsWith(`${kind}:`)) continue;
      const text = withText.includes(kind);
      const owner = only?.slice(kind.length + 1);
      const page = this.db!.prepare(`SELECT thread_id, owner_id, seq${text ? ", record" : ""} FROM threads WHERE owner_kind = ?${owner !== undefined ? " AND owner_id = ?" : ""} AND (owner_id, seq) > (?, ?) ORDER BY owner_id, seq LIMIT ${PAGE_ROWS}`);
      let cursor: [string, number] = ["", Number.MIN_SAFE_INTEGER];
      for (;;) {
        const rows = (owner !== undefined ? page.all(kind, owner, ...cursor) : page.all(kind, ...cursor)) as { thread_id: string; owner_id: string; seq: number; record?: string }[];
        if (!rows.length) break;
        for (const row of rows) {
          const key = `${kind}:${row.owner_id}`;
          let one = held.get(key);
          if (!one) held.set(key, one = { ids: [], texts: text ? [] : undefined, seqs: [] });
          one.ids.push(row.thread_id);
          one.seqs.push(row.seq);
          one.texts?.push(row.record!);
        }
        cursor = [rows.at(-1)!.owner_id, rows.at(-1)!.seq];
        yield;
      }
    }
    return held;
  }

  private apply(next: Map<string, Held | null>): void {
    for (const [key, held] of next) if (held) this.held.set(key, held); else this.held.delete(key);
  }

  /** False (and a rebuild scheduled) when registry.db is gone or another file took its name since it was opened. */
  private sameFile(): boolean {
    const now = Date.now();
    if (now - this.checkedAt < FILE_RECHECK_MS) return true;
    this.checkedAt = now;
    const ino = this.fileIno();
    if (ino === undefined || ino === this.ino) return true;
    // Path 3 of section 4 (c1): never discard/reset on inode change unless mayDiscardRows says the rows are a copy.
    if (!mayDiscardRows(this.dataDir)) {
      this.stop("off", "registry.db changed on disk in a flipped folder; leaving rows untouched");
      return false;
    }
    this.log("thread rows: registry.db was removed or replaced under the server; making it again from bots.json and groups.json");
    this.reset(false);
    return false;
  }

  /** The database file's inode; null when it is gone (ENOENT); undefined when it could not be looked at (a scanner's
   * moment on Windows), which never counts as gone. */
  private fileIno(): number | null | undefined {
    try { return statSync(registryDbPath(this.dataDir)).ino; } catch (error) { return (error as { code?: unknown }).code === "ENOENT" ? null : undefined; }
  }

  /** Closes the database (first: Windows refuses to delete an open file), moves it aside (when damaged) or removes it,
   * and builds it again in a later turn, outside any save. */
  private reset(damaged = false): void {
    // Path 3 of section 4 (c1): always gate reset behind mayDiscardRows before closing/modifying disk.
    if (!mayDiscardRows(this.dataDir)) {
      this.stop("off", "refused to reset registry.db in a flipped folder");
      return;
    }
    this.close();
    try {
      if (damaged) moveDamagedRegistryDb(this.dataDir);
      else removeRegistryDb(this.dataDir);
    } catch {}
    this.scheduleStart();
  }

  private failed(error: unknown, during: "flush" | "rebuild" | "repair"): void {
    this.counts.writeFailures++;
    if (damagedDatabase(error)) {
      // Path 2 of section 4 (c1): only move aside and rebuild on a corrupt-looking error when mayDiscardRows agrees.
      if (!mayDiscardRows(this.dataDir)) {
        this.stop("failed", `registry.db reported damage (${sqliteReason(error)}), but mayDiscardRows refused; leaving the file alone`);
        return;
      }
      this.log(`thread rows: registry.db is damaged (${sqliteReason(error)}); moving it aside and making it again from bots.json and groups.json`);
      this.reset(true);
      return;
    }
    if (!this.failing) this.log(`thread rows: a row write failed during the ${during} (${sqliteReason(error)}); bots.json and groups.json are unaffected, and the rows catch up at the next save`);
    this.failing = true;
    if (during === "rebuild") this.stop("failed", sqliteReason(error));
    else this.onSettled?.();
  }

  /** A start in a later turn, outside any save; it does nothing if the rows were closed (the maintenance flush) or
   * stopped meanwhile, so a close always wins over a start already scheduled. */
  private scheduleStart(): void {
    this.state = "waiting";
    setImmediate(() => { if (this.state === "waiting") this.start(); });
  }

  private stop(state: "off" | "failed", reason: string): void {
    // One line per distinct reason: a database that keeps failing the same way (a foreign schema, a lasting permission
    // problem) is not logged on every retry.
    if (reason !== this.lastLogged) this.log(`thread rows: ${reason}`);
    this.lastLogged = reason;
    this.job = null;
    this.queue.length = 0;
    if (this.db) { this.rollback(); try { this.db.close(); } catch {} }
    this.db = null;
    this.statements = null;
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.state = state;
    this.reason = reason;
    // A failure to open or rebuild (a full disk, a permission) is tried again: a minute later, then twice as long each
    // time, up to six hours.
    if (state === "failed") {
      const delay = Math.min(6 * 60 * 60_000, 60_000 * 2 ** this.retries++);
      setTimeout(() => { if (this.state === "failed") { this.state = "waiting"; this.start(); } }, delay).unref?.();
    }
  }

  private walSize(): number {
    try { return statSync(`${registryDbPath(this.dataDir)}-wal`).size; } catch { return 0; }
  }

  /** A PASSIVE checkpoint when the log is over 1 MB and no commit came in the last second, or at once (`force`, the log
   * reached 16 MB). Never inside a save, nor while sliced work holds a transaction open. */
  checkpoint(force: boolean): boolean {
    if (!this.db || this.state !== "ready" || this.job) return false;
    const size = this.walSize();
    if (!force && (size < CHECKPOINT_ABOVE || Date.now() - this.lastCommitAt < IDLE_MS)) return false;
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      this.counts.checkpoints++;
      return true;
    } catch {
      return false;
    }
  }
}
