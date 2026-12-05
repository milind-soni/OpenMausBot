// The thread rows of stage (b) (docs/design/threads-in-sqlite.md, section 4 (b)): after each successful write of
// bots.json or groups.json, the threads whose text changed are written to registry.db in one transaction, from exactly the
// strings the file was built from, with the file's identity (a hash folded from its owners' hashes, bots-text.ts). The
// JSON stays the only truth: a row write that fails never throws to the save that wrote the file. It is counted and
// logged, the stored identity no longer matches the file, and the next flush writes what is still owed (the rows'
// own record of what they hold, `held`, moves only when a commit succeeds).
// The rows start after the server listens (start), never on the way to it: the first start backfills every thread in
// one transaction, and a later start whose stored identity does not match the file (a rollback release wrote it, a
// restore, a hand edit) rebuilds the rows from the file, diffed per owner. The database is disposable here: one that is
// damaged, or deleted under the server, is made again from the JSON.
import { statSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";

import type { OwnerText } from "./bots-text.ts";
import { damagedDatabase, openRegistryDb, quickCheck, RegistryDbVersionError, registryDbPath, removeRegistryDb, sqliteReason } from "./registry-db.ts";

export type RowFile = "bots" | "groups";
export type OwnerKind = "bot" | "group";
export const ROW_KIND: Record<RowFile, OwnerKind> = { bots: "bot", groups: "group" };
const FILES: readonly RowFile[] = ["bots", "groups"];

/** What the file holds now: its owners' texts (from its last write, or from the text read at load) and its identity. */
export type FileTexts = { owners: readonly OwnerText[]; identity: string };

export interface RowSources {
  /** The file's texts now; undefined when nothing readable was loaded and nothing written since (its rows are kept). */
  file(file: RowFile): FileTexts | undefined;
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

/** Above this many threads the backfill and rebuild run one owner per transaction, yielding between owners. */
export const ONE_TRANSACTION_MAX = 50_000;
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
  backfill: { state: "none" | "partial" | "done"; rows: number; ms: number; at: number | null };
  duplicates: number;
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

type Statements = Record<"upsert" | "seq" | "delete" | "deleteOwner" | "meta", StatementSync>;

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
  /** What the rows hold, per owner ("bot:<id>" / "group:<id>"). */
  readonly held = new Map<string, Held>();
  /** The identity each file's rows were last committed with. */
  private readonly committed: Partial<Record<RowFile, string>> = {};
  private readonly staleFiles = new Set<RowFile>();
  private readonly counts = { commits: 0, writeFailures: 0, checkpoints: 0, rebuilds: 0, duplicates: 0 };
  private backfill: RowCounts["backfill"] = { state: "none", rows: 0, ms: 0, at: null };
  /** Runs after a start or rebuild leaves the rows ready (the verifier's first pass). */
  onReady: (() => void) | null = null;

  constructor(dataDir: string, sources: RowSources, options: { version: string; log?: (line: string) => void }) {
    this.dataDir = dataDir;
    this.sources = sources;
    this.version = options.version;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  get ready(): boolean { return this.state === "ready"; }
  get database(): DatabaseSync | null { return this.state === "ready" ? this.db : null; }

  /** Opens the rows and makes them match the files (a backfill the first time). Runs once after the server listens;
   * never throws. Above ONE_TRANSACTION_MAX threads it returns before it is done and finishes in later turns. */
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
    try {
      this.rebuild();
    } catch (error) {
      this.failed(error, "rebuild");
    }
  }

  /** After a successful write of `file`: the rows of every owner whose text changed, and the identity, in one
   * transaction. Never throws. */
  flush(file: RowFile, owners: readonly OwnerText[], identityOf: () => string): void {
    if (this.state === "closed") { this.state = "waiting"; setImmediate(() => this.start()); return; }
    if (this.state !== "ready") return;
    if (!this.sameFile()) return;
    const identity = identityOf();
    const ops: Op[] = [], next = new Map<string, Held | null>(), kind = ROW_KIND[file];
    const counts = { duplicates: 0 };
    const seen = new Set<string>();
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
      ops.push({ op: "deleteOwner", kind, owner: key.slice(kind.length + 1) });
      next.set(key, null);
    }
    if (!ops.length && this.committed[file] === identity) { this.apply(next); return; }
    try {
      this.commit(ops, [[`identity.${file}`, identity]]);
    } catch (error) {
      this.staleFiles.add(file);
      this.failed(error, "flush");
      return;
    }
    this.apply(next);
    this.committed[file] = identity;
    this.staleFiles.delete(file);
    this.counts.duplicates = Math.max(this.counts.duplicates, counts.duplicates);
  }

  /** Something outside a commit threw during a flush (a bug, or the file system): counted and logged like a failed
   * commit, and the file's rows stay owed (`held` did not move). */
  unexpected(file: RowFile, error: unknown): void {
    this.staleFiles.add(file);
    this.failed(error, "flush");
  }

  /** Writes `owner`'s rows from `text` (memory's own serialization) after the verifier found them different: rows may run
   * ahead of the file until its next whole pass. `rows` is what the database holds of the owner now. */
  repair(kind: OwnerKind, text: OwnerText, rows: { ids: string[]; texts: string[]; seqs: number[] }, base: OwnerText | undefined): void {
    if (this.state !== "ready") return;
    const ops: Op[] = [];
    const seqs = plan(kind, text.id, rows, text, ops, { duplicates: 0 });
    this.commit(ops, []);
    this.held.set(`${kind}:${text.id}`, { source: text, seqs, ...(base ? { base } : {}) });
  }

  /** Stops for good, quietly (a newer Store took over the folder). */
  retire(): void {
    this.close();
    this.state = "off";
    this.reason = "retired";
  }

  /** Lets go of the database (the maintenance flush, shutdown). The next flush starts the rows again, checking them
   * against the files, since a restore may have replaced both. */
  close(): void {
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    if (this.db) {
      try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); this.counts.checkpoints++; } catch {}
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
    const db = this.db!, s = this.statements!;
    const fault = (step: "begin" | "write" | "commit") => {
      if (rowFaults.failNext !== step) return;
      rowFaults.failNext = null;
      throw Object.assign(new Error(`injected row write failure at ${step}`), { code: "ERR_SQLITE_ERROR", errcode: rowFaults.errcode, errstr: rowFaults.errcode === 11 ? "database disk image is malformed" : "database or disk is full" });
    };
    fault("begin");
    db.exec("BEGIN IMMEDIATE");
    try {
      fault("write");
      for (const op of ops) {
        if (op.op === "upsert") s.upsert.run(op.id, op.kind, op.owner, op.seq, op.record);
        else if (op.op === "seq") s.seq.run(op.seq, op.id, op.kind, op.owner);
        else if (op.op === "delete") s.delete.run(op.id, op.kind, op.owner);
        else if (op.op === "deleteOwner") s.deleteOwner.run(op.kind, op.owner);
        else db.exec("DELETE FROM threads");
      }
      for (const [key, value] of meta) s.meta.run(key, value);
      rowFaults.beforeCommit?.();
      fault("commit");
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    this.counts.commits++;
    this.lastCommitAt = Date.now();
    if (this.failing) { this.failing = false; this.log("thread rows: writing again"); }
    if (++this.commitsSinceSizeCheck >= 64) { this.commitsSinceSizeCheck = 0; if (this.walSize() >= CHECKPOINT_FORCE_AT) setImmediate(() => this.checkpoint(true)); }
  }

  /** A read of the rows' meta value, parsed; undefined when absent or unreadable. */
  meta<T>(key: string): T | undefined {
    const row = this.db?.prepare("SELECT value FROM registry_meta WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.value) as T; } catch { return row.value as T; }
  }

  private open(): void {
    let db: DatabaseSync;
    try {
      db = openRegistryDb(this.dataDir);
      const check = quickCheck(db);
      if (check !== "ok") { try { db.close(); } catch {} throw Object.assign(new Error(`quick_check: ${check}`), { errcode: 11 }); }
    } catch (error) {
      if (!damagedDatabase(error)) throw error;
      // Disposable while the JSON holds every thread: made again from it.
      this.log(`thread rows: registry.db is damaged (${sqliteReason(error)}); making it again from bots.json and groups.json`);
      removeRegistryDb(this.dataDir);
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

  /** Makes the rows match the files: a backfill when none finished (every row deleted, then every thread written), else a
   * diff of each owner against what the database holds, trusting rows whose stored identity matches the file. */
  private rebuild(): void {
    const started = Date.now();
    const texts = { bots: this.sources.file("bots"), groups: this.sources.file("groups") };
    const backfill = this.meta<{ state?: string }>("backfill");
    const fresh = backfill?.state !== "done" && backfill?.state !== "partial";
    const trusted = (file: RowFile) => backfill?.state === "done" && texts[file] !== undefined && this.meta<string>(`identity.${file}`) === texts[file]!.identity;
    const total = FILES.reduce((sum, file) => sum + (texts[file]?.owners.reduce((n, owner) => n + (owner.tasks?.length ?? 0), 0) ?? 0), 0);
    this.counts.duplicates = 0;
    const held = fresh ? new Map<string, HeldRows>() : this.readHeld(FILES.filter((file) => !trusted(file)));
    const owners = FILES.flatMap((file) => (texts[file]?.owners ?? []).map((owner) => ({ file, owner })));
    // Every owner's ops, and what the rows hold after them.
    const work = (from: number, to: number, ops: Op[], next: Map<string, Held | null>) => {
      for (let i = from; i < to; i++) {
        const { file, owner } = owners[i]!, kind = ROW_KIND[file], key = `${kind}:${owner.id}`;
        if (next.has(key)) continue;
        const was = held.get(key);
        next.set(key, { source: owner, seqs: plan(kind, owner.id, fresh ? undefined : was, owner, ops, this.counts) });
        held.delete(key);
      }
    };
    const orphans = (ops: Op[], next: Map<string, Held | null>) => {
      // Rows of owners in neither file go, but only when both files were read: an unreadable file is not "every thread
      // was deleted".
      if (!this.sources.parsed("bots") || !this.sources.parsed("groups")) return;
      for (const key of held.keys()) {
        const [kind, ...rest] = key.split(":");
        ops.push({ op: "deleteOwner", kind: kind as OwnerKind, owner: rest.join(":") });
        next.set(key, null);
      }
    };
    const done = (next: Map<string, Held | null>, ops: Op[]) => {
      const meta: [string, string][] = [["backfill", JSON.stringify({ state: "done", rows: total, at: Date.now(), by: this.version })], ["written_by", this.version], ["layout", "json"]];
      for (const file of FILES) if (texts[file]) meta.push([`identity.${file}`, texts[file]!.identity]);
      this.commit(ops, meta);
      this.apply(next);
      for (const file of FILES) if (texts[file]) { this.committed[file] = texts[file]!.identity; this.staleFiles.delete(file); }
      this.backfill = { state: "done", rows: total, ms: Date.now() - started, at: Date.now() };
      this.counts.rebuilds++;
      this.state = "ready";
      this.reason = undefined;
      this.onReady?.();
    };
    if (total <= ONE_TRANSACTION_MAX) {
      const ops: Op[] = fresh ? [{ op: "clear" }] : [], next = new Map<string, Held | null>();
      work(0, owners.length, ops, next);
      if (!fresh) orphans(ops, next);
      done(next, ops);
      return;
    }
    // One owner per transaction, yielding between them; a crash leaves `partial`, and the next start diffs again.
    if (fresh) this.commit([{ op: "clear" }], [["backfill", JSON.stringify({ state: "partial", rows: 0, at: Date.now(), by: this.version })]]);
    let at = 0;
    const step = () => {
      if (this.state !== "rebuilding") return;
      try {
        const deadline = Date.now() + 50;
        while (at < owners.length && Date.now() < deadline) {
          const ops: Op[] = [], next = new Map<string, Held | null>();
          work(at, at + 1, ops, next);
          this.commit(ops, [["backfill", JSON.stringify({ state: "partial", rows: at + 1, at: Date.now(), by: this.version })]]);
          this.apply(next);
          at++;
        }
        if (at < owners.length) { setImmediate(step); return; }
        const ops: Op[] = [], next = new Map<string, Held | null>();
        if (!fresh) orphans(ops, next);
        done(next, ops);
      } catch (error) {
        this.failed(error, "rebuild");
      }
    };
    setImmediate(step);
  }

  /** What the database holds of each owner (ids, texts, seqs in seq order), for the files given; the other files' owners
   * are trusted to hold their file's texts exactly. */
  private readHeld(untrusted: readonly RowFile[]): Map<string, { ids: string[]; texts: string[] | undefined; seqs: number[] }> {
    const held = new Map<string, { ids: string[]; texts: string[] | undefined; seqs: number[] }>();
    const kinds = new Set(untrusted.map((file) => ROW_KIND[file]));
    for (const kind of ["bot", "group"] as const) {
      const withText = kinds.has(kind);
      const rows = this.db!.prepare(`SELECT thread_id, owner_id, seq${withText ? ", record" : ""} FROM threads WHERE owner_kind = ? ORDER BY owner_id, seq`).all(kind) as { thread_id: string; owner_id: string; seq: number; record?: string }[];
      for (const row of rows) {
        const key = `${kind}:${row.owner_id}`;
        let one = held.get(key);
        if (!one) held.set(key, one = { ids: [], texts: withText ? [] : undefined, seqs: [] });
        one.ids.push(row.thread_id);
        one.seqs.push(row.seq);
        one.texts?.push(row.record!);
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
    this.log("thread rows: registry.db was removed or replaced under the server; making it again from bots.json and groups.json");
    this.reset();
    return false;
  }

  /** The database file's inode; null when it is gone (ENOENT); undefined when it could not be looked at (a scanner's
   * moment on Windows), which never counts as gone. */
  private fileIno(): number | null | undefined {
    try { return statSync(registryDbPath(this.dataDir)).ino; } catch (error) { return (error as { code?: unknown }).code === "ENOENT" ? null : undefined; }
  }

  /** Closes and removes the database and builds it again in a later turn, outside any save. */
  private reset(): void {
    this.close();
    try { removeRegistryDb(this.dataDir); } catch {}
    this.state = "waiting";
    setImmediate(() => this.start());
  }

  private failed(error: unknown, during: "flush" | "rebuild"): void {
    this.counts.writeFailures++;
    if (damagedDatabase(error)) {
      this.log(`thread rows: registry.db is damaged (${sqliteReason(error)}); making it again from bots.json and groups.json`);
      this.reset();
      return;
    }
    if (!this.failing) this.log(`thread rows: a row write failed during the ${during} (${sqliteReason(error)}); bots.json and groups.json are unaffected, and the rows catch up at the next save`);
    this.failing = true;
    if (during === "rebuild") this.stop("failed", sqliteReason(error));
  }

  private stop(state: "off" | "failed", reason: string): void {
    this.log(`thread rows: ${reason}`);
    if (this.db) { try { this.db.close(); } catch {} }
    this.db = null;
    this.statements = null;
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.state = state;
    this.reason = reason;
    // A failure to open or rebuild (a full disk, a permission) is tried again a minute later.
    if (state === "failed") setTimeout(() => { if (this.state === "failed") { this.state = "waiting"; this.start(); } }, 60_000).unref?.();
  }

  private walSize(): number {
    try { return statSync(`${registryDbPath(this.dataDir)}-wal`).size; } catch { return 0; }
  }

  /** A PASSIVE checkpoint when the log is over 1 MB and no commit came in the last second, or at once (`force`, the log
   * reached 16 MB). Never inside a save. */
  checkpoint(force: boolean): boolean {
    if (!this.db || this.state !== "ready") return false;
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
