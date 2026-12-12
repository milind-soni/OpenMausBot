// The registry of a flipped folder (docs/design/threads-in-sqlite.md, section 4 (c2)): threads live in registry.db,
// the bot and room records in bots.json and groups.json. Its own class, apart from stage (b)'s RowRegistry: rows
// commit inside the save with synchronous=FULL and a failure throws, so commitRegistryChange puts memory back. There
// is no deferred flush, no rebuild and no reset, and nothing here removes the database or a conversation's row: a
// thread a person deletes keeps its row, marked deleted (section 13).
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { botSafetyPart, threadSafetyPart } from "./bot-safety-digest.ts";
import { DATA_DIR } from "./config.ts";
import { registryDbPath, sqliteReason } from "./registry-db.ts";
import {
  acceptHash, countTranscriptsWithoutRows, deleteMeta, flippedFaults, hashFileText, permissionChanged, readHistory, recordsFileText, setMeta,
  sqliteFault, writeHistory, writeRecordsFile, type FlippedHealthCounts, type HeldOwner, type UndoRecord,
} from "./registry-flipped-io.ts";
import { checkFlippedFiles, countOrphanOwners, loadFlippedFile } from "./registry-flipped-load.ts";
import { applyUndo, bumpGeneration, loadErrorOf, openFlippedDb, resolveUndo, type OpenedRegistry } from "./registry-flipped-open.ts";
import { leftOut, planFile, type FilePlan, type Named, type RowOp } from "./registry-flipped-plan.ts";
import { readGenerationFile, writeGenerationFile } from "./registry-generation.ts";
import { ROW_KIND, type OwnerKind, type RowFile } from "./registry-rows.ts";
import { RegistryLoadError } from "./registry-stop.ts";
import { BOTS_FILE, BOTS_SAVE_CHECK_ENV, GROUPS_FILE, type RegistryDurability, type RegistryOwner, type RegistryStore } from "./registry-store.ts";
import { batchSaves, saveLater, saveSoon } from "./save-batch.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

export { flippedFaults, type FlippedHealthCounts } from "./registry-flipped-io.ts";
export { RegistryLoadError } from "./registry-stop.ts";

const CHECKPOINT_EVERY_MS = 30_000;
const CHECKPOINT_ABOVE = 1024 * 1024;
const CHECKPOINT_FORCE_AT = 16 * 1024 * 1024;
/** How long after a narrowed save a whole pass looks for changes no save named (section 3, the whole-pass policy). */
export const WHOLE_PASS_AFTER_MS = 60_000;

type Owners = readonly (BotRecord | GroupRecord)[];
type Entry = { file: RowFile; owners: Owners; current: boolean; narrow: boolean };
type Prev = { owner_kind: OwnerKind; owner_id: string; seq: number; record: string };
const SAFETY = { owner: botSafetyPart as (owner: unknown) => string, thread: threadSafetyPart as (task: unknown) => string | undefined };

export class FlippedRegistry implements RegistryStore {
  private readonly dataDir: string;
  private readonly paths: Record<RowFile, string>;
  private readonly log: (line: string) => void;
  /** In tests and fixture servers a narrowed save is compared with a whole one, and a change it left out throws. */
  private readonly checks: boolean;
  private opened: OpenedRegistry | null = null;
  private generation = 0;
  private started = false;
  /** A person chose to go on with this database: on until every file that was newer than it has been written again. */
  private accepted = false;
  private acceptedFor: string | null = null;
  private checkedBoth = false;
  private undoOutstanding = false;
  private retired = false;
  /** What the rows and the files hold of each owner, by "bot:<id>" / "group:<id>". */
  private readonly held = new Map<string, HeldOwner>();
  private readonly order: Record<RowFile, string[]> = { bots: [], groups: [] };
  private readonly fileText: Partial<Record<RowFile, string | null>> = {};
  /** The live list's owners at its last write: a narrowed save needs the same objects in the same places. */
  private readonly live: Partial<Record<RowFile, readonly object[]>> = {};
  private readonly named = new Map<string, Named>();
  /** Files whose records must be written again at their next save, whatever it changed. */
  private readonly rewrite = new Set<RowFile>();
  private readonly gone = new Set<string>();
  private narrowing = false;
  private staging = false;
  private batchDepth = 0;
  private readonly passKeys: Record<RowFile, object> = { bots: {}, groups: {} };
  private readonly loaded = new Set<RowFile>();
  private readonly staged = new Map<RowFile, Entry>();
  private wholePass: (() => void) | null = null;
  private wholePassTimer: ReturnType<typeof setTimeout> | null = null;
  private comparing = false;
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private lastCommitAt = 0;
  private sinceSizeCheck = 0;
  private readonly counts = { commits: 0, checkpoints: 0, repaired: 0, jsonWriteFailures: 0, generationWriteFailures: 0, unacceptedFiles: 0, orphanOwners: 0, transcriptsWithoutRows: 0 };

  constructor(_memory?: unknown, options: { dataDir?: string; log?: (line: string) => void; checks?: boolean } = {}) {
    this.checks = options.checks ?? (process.env.VITEST !== undefined || process.env[BOTS_SAVE_CHECK_ENV] === "1");
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.paths = this.dataDir === DATA_DIR ? { bots: BOTS_FILE, groups: GROUPS_FILE } : { bots: join(this.dataDir, "bots.json"), groups: join(this.dataDir, "groups.json") };
    this.log = options.log ?? ((line) => console.warn(line));
  }

  private get layout(): "rows" | "flipping" { return this.opened?.layout ?? "rows"; }

  /** The database, opened without creating it. The first open of a process settles a cut-off save and checks the
   * generation file; a failure is thrown as the stop it means. */
  private open(): DatabaseSync {
    if (this.opened) return this.opened.db;
    if (this.retired) throw new Error("this registry was retired: a newer Store has the data folder");
    const opened = openFlippedDb(this.dataDir);
    try {
      let generation = opened.generation;
      const settled = resolveUndo(opened.db, (file) => this.paths[file], generation);
      if (settled) {
        generation = settled.generation;
        this.log(`thread rows: a save that was cut off before it finished was ${settled.outcome === "accepted" ? "completed" : "put back"}`);
      }
      if (!this.started) {
        const mark = readGenerationFile(this.dataDir);
        if (mark && mark.database === opened.databaseId) {
          // Evidence 3: the file outside the database recorded commits this database does not have.
          if (mark.generation > generation) {
            const gap = mark.generation - generation;
            throw new RegistryLoadError("newer_generation", `the conversation database is ${gap} change${gap === 1 ? "" : "s"} behind the last one this folder recorded, so it is an older copy`, gap);
          }
          this.accepted = mark.accepted === opened.generation;
          this.acceptedFor = this.accepted ? mark.for ?? null : null;
        }
        this.counts.transcriptsWithoutRows = countTranscriptsWithoutRows(this.dataDir, opened.db);
      }
      this.opened = opened;
      this.generation = generation;
      this.started = true;
      this.undoOutstanding = false;
      if (settled) this.writeGeneration(false);
    } catch (error) {
      try { opened.db.close(); } catch {}
      throw loadErrorOf(error, "opening the conversation database");
    }
    this.checkpointTimer ??= setInterval(() => this.checkpoint(false), CHECKPOINT_EVERY_MS);
    this.checkpointTimer.unref?.();
    return opened.db;
  }

  private load<T extends { id: string }>(file: RowFile): T[] {
    const kind = ROW_KIND[file];
    try {
      const db = this.open();
      // What the acceptance covers: a copy a person restored, or a missing or damaged database they answered, covers
      // both kinds of evidence; otherwise only the kind of the stop they answered.
      const answered = this.accepted ? (this.acceptedFor ?? "").split("+") : [];
      const whole = answered.some((one) => one === "restore-copy" || one.startsWith("db_"));
      const ctx = { db, generation: this.generation, accepted: { records: whole || answered.includes("newer_record"), threads: whole || answered.includes("missing_active_thread") }, pathOf: (one: RowFile) => this.paths[one], log: this.log };
      // Both files are looked at before either load writes anything, so a start that stops has changed nothing.
      if (!this.checkedBoth) { checkFlippedFiles(ctx); this.checkedBoth = true; }
      const loaded = loadFlippedFile<T>(ctx, file);
      for (const key of Array.from(this.held.keys())) if (key.startsWith(`${kind}:`)) this.held.delete(key);
      for (const [id, held] of loaded.held) this.held.set(`${kind}:${id}`, held);
      for (const key of Array.from(this.named.keys())) if (key.startsWith(`${kind}:`)) this.named.delete(key);
      for (const id of loaded.repointed) this.named.set(`${kind}:${id}`, new Set());
      this.order[file] = [...loaded.held.keys()];
      this.fileText[file] = loaded.text;
      this.live[file] = undefined;
      if (loaded.generation !== this.generation) { this.generation = loaded.generation; this.writeGeneration(false); }
      if (loaded.unaccepted) this.counts.unacceptedFiles++;
      if (loaded.rewrite) this.rewrite.add(file); else this.rewrite.delete(file);
      this.loaded.add(file);
      this.counts.orphanOwners = countOrphanOwners(db, new Set(this.held.keys()));
      if (loaded.rewrite && !loaded.waitsForRepair) this.housekeep(file);
      if (this.loaded.size === 2 && !this.rewrite.size) this.accepted = false;
      return loaded.records;
    } catch (error) {
      throw loadErrorOf(error, `loading ${file}.json`);
    }
  }

  loadBots(): BotRecord[] {
    return this.load<BotRecord>("bots");
  }

  loadGroups(): GroupRecord[] {
    return this.load<GroupRecord>("groups");
  }

  writeBots(bots: readonly BotRecord[], current: boolean): void {
    this.write({ file: "bots", owners: bots, current, narrow: this.narrowing && current });
  }

  writeGroups(groups: readonly GroupRecord[]): void {
    this.write({ file: "groups", owners: groups, current: false, narrow: false });
  }

  private write(entry: Entry): void {
    this.narrowing = false; // one narrowed write per request; any other save made during it (by a listener) is whole
    if (this.staging) this.staged.set(entry.file, entry);
    else this.commit([entry]);
  }

  private name(owner: RegistryOwner, threadIds: string | readonly string[] | undefined): void {
    const key = `${owner.kind}:${owner.id}`, was = this.named.get(key);
    if (was === true) return;
    if (threadIds === undefined) { this.named.set(key, true); return; }
    const set = was ?? new Set<string>();
    if (typeof threadIds === "string") set.add(threadIds); else for (const id of threadIds) set.add(id);
    this.named.set(key, set);
  }

  upsertThread(owner: RegistryOwner, threadId: string | undefined, durability: RegistryDurability, write: () => void): void {
    this.upsertThreads(owner as RegistryOwner & { kind: "bot" }, threadId === undefined ? undefined : [threadId], durability, write);
  }

  upsertThreads(owner: RegistryOwner, threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void {
    this.name(owner, threadIds);
    const whole = write;
    // Only a bot's save is narrowed to what it names, as in the JSON layout: a room's save always looks at every room.
    if (owner.kind === "bot") {
      this.wholePass = whole;
      write = () => { this.narrowing = true; try { whole(); } finally { this.narrowing = false; } };
    }
    if (durability === "later") saveLater(this.paths.bots, write);
    else if (durability === "pass") saveSoon(this.passKeys[owner.kind === "bot" ? "bots" : "groups"], () => this.stage(write));
    else write();
  }

  /** Inside `batch`, the pass's writes of both files are held and committed together, in one transaction. */
  private stage(write: () => void): void {
    if (this.batchDepth === 0) { write(); return; }
    this.staging = true;
    try { write(); } finally { this.staging = false; }
  }

  changedInPlace(owner: RegistryOwner, threadId?: string): void {
    this.name(owner, threadId);
  }

  deleteThreads(owner: RegistryOwner, _threadIds: readonly string[], write: () => void): void {
    // The save finds the threads that left the owner's list by their ids; their rows stay, marked deleted. A thread the
    // deletion opens is named on its own (changedInPlace), so no other thread is serialized again.
    this.upsertThreads(owner as RegistryOwner & { kind: "bot" }, [], "now", write);
  }

  deleteOwner(owner: RegistryOwner, write: () => void): void {
    const key = `${owner.kind}:${owner.id}`;
    this.gone.add(key);
    try { write(); } finally { this.gone.delete(key); }
  }

  batch<T>(run: () => T): T {
    this.batchDepth++;
    try {
      return batchSaves(run);
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.staged.size) {
        const entries = [...this.staged.values()];
        this.staged.clear();
        try {
          this.commit(entries);
        } catch (error) {
          // As a batched save of the JSON layout: the changes stay in memory and the next save of the file writes them.
          console.error("a batched save failed; the next save of the file retries it", error);
          for (const entry of entries) this.live[entry.file] = undefined;
        }
      }
    }
  }

  private heldInRows(db: DatabaseSync, kind: OwnerKind, id: string): HeldOwner | undefined {
    const rows = db.prepare("SELECT thread_id, seq, record FROM threads WHERE owner_kind = ? AND owner_id = ? AND deleted_at IS NULL ORDER BY seq").all(kind, id) as { thread_id: string; seq: number; record: string }[];
    return rows.length ? { ids: rows.map((row) => row.thread_id), texts: rows.map((row) => row.record), seqs: rows.map((row) => row.seq), record: "", threadless: false } : undefined;
  }

  private plan(db: DatabaseSync, entry: Entry, narrow: boolean): FilePlan {
    const kind = ROW_KIND[entry.file];
    return planFile({
      file: entry.file,
      owners: entry.owners,
      held: (id) => this.held.get(`${kind}:${id}`),
      heldInRows: (id) => this.heldInRows(db, kind, id),
      order: this.order[entry.file],
      ...(narrow ? { named: (id: string) => this.named.get(`${kind}:${id}`) } : {}),
      ...(entry.file === "bots" ? { safety: SAFETY } : {}),
    });
  }

  /** Whether this save may look only at what was named: the live list, holding the same owners in the same places as at
   * its last write. (The plan itself compares every bot's and every thread's safety fields, named or not.) */
  private narrows(entry: Entry): boolean {
    const was = this.live[entry.file];
    if (!entry.narrow || !was || this.rewrite.has(entry.file) || was.length !== entry.owners.length) return false;
    for (let i = 0; i < was.length; i++) if (was[i] !== entry.owners[i]) return false;
    return true;
  }

  /** One save: the rows of every file in `entries` in one FULL commit, then each file whose records changed is renamed
   * into place and accepted (section 4 (c2), "writing a flipped folder"). Throws when the save did not take effect. */
  private commit(entries: readonly Entry[]): void {
    const db = this.open();
    if (this.undoOutstanding) this.settle(db);
    const plans = entries.map((entry) => {
      const narrow = this.narrows(entry), made = this.plan(db, entry, narrow);
      if (narrow && (this.checks || this.comparing)) {
        const missed = leftOut(this.plan(db, entry, false), made);
        if (missed.length && this.checks) throw new Error(`a narrowed save left out a change to ${missed.slice(0, 5).join(", ")}: name its owner (and the thread that changed), or save it whole`);
      }
      if (!narrow && this.comparing) this.counts.repaired += leftOut(made, this.plan(db, entry, true)).length;
      if (this.rewrite.has(entry.file)) made.recordChanged = true;
      return { entry, narrow, plan: made };
    });
    this.commitPlans(db, plans);
  }

  /** The records of `file` written again as the rows' side has them (inline threads dropped, the generation current):
   * not part of a person's save, so a failure is logged and the next save of the file tries again, never thrown. */
  private housekeep(file: RowFile): void {
    try {
      const db = this.open();
      if (this.undoOutstanding) this.settle(db);
      const plan: FilePlan = { file, kind: ROW_KIND[file], ops: [], next: new Map(), order: this.order[file], created: [], absent: [], recordChanged: true, permission: false, duplicates: 0 };
      this.commitPlans(db, [{ entry: null, narrow: false, plan }]);
    } catch (error) {
      this.log(`thread rows: ${file}.json could not be written again yet (${sqliteReason(error)}); its next save does it`);
    }
  }

  private commitPlans(db: DatabaseSync, plans: readonly { entry: Entry | null; narrow: boolean; plan: FilePlan }[]): void {
    if (plans.every(({ plan }) => !plan.ops.length && !plan.recordChanged)) {
      for (const one of plans) this.settled(one.entry, one.narrow, one.plan);
      return;
    }

    const undo: UndoRecord = { files: [], rows: [], tombstones: [] };
    const texts = new Map<RowFile, string>();
    let permission = plans.some(({ plan }) => plan.permission), generation: number;
    if (flippedFaults.failCommit !== null) {
      const errcode = flippedFaults.failCommit;
      flippedFaults.failCommit = null;
      throw sqliteFault(errcode);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      generation = bumpGeneration(db, this.generation);
      if (this.writeRows(db, plans.map(({ plan }) => plan), undo)) permission = true;
      for (const { plan } of plans) {
        if (!plan.recordChanged) continue;
        const kind = plan.kind;
        const records = plan.order.map((id) => plan.next.get(id) ?? this.held.get(`${kind}:${id}`)!);
        const text = recordsFileText(records, generation), pendingHash = hashFileText(text);
        texts.set(plan.file, text);
        writeHistory(db, plan.file, [...readHistory(db, plan.file).filter((entry) => entry.hash !== pendingHash), { hash: pendingHash, state: "pending" }]);
        undo.files.push({ file: plan.file, pendingHash, previousText: this.previousText(plan.file) });
      }
      if (undo.files.length) setMeta(db, "undo", JSON.stringify(undo));
      db.exec("COMMIT");
    } catch (error) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    this.generation = generation;
    this.counts.commits++;
    this.lastCommitAt = Date.now();
    flippedFaults.afterCommit?.();

    // The evidence file. A permission change must leave synced evidence: when that fails the save is put back and
    // throws. Any other failure only weakens the check, and is counted.
    if (!this.writeGeneration(permission) && permission) {
      const back = this.putBack(db, undo);
      if (!back && undo.files.length) this.undoOutstanding = true;
      if (back || undo.files.length) throw new Error("the change could not be recorded durably (registry.generation could not be written); it was not saved");
      this.log("thread rows: registry.generation could not be written and the change could not be put back; the change is saved, and the evidence file is behind until the next save");
    }
    const pending = undo.files.length > 0 && this.rename(db, undo, texts);
    const accepted = this.accepted;
    for (const one of plans) this.settled(one.entry, one.narrow, one.plan, texts.get(one.plan.file));
    if (pending) this.accept(db, undo);
    if (accepted && !this.accepted) this.writeGeneration(false);
    if (++this.sinceSizeCheck >= 64) { this.sinceSizeCheck = 0; if (this.walSize() >= CHECKPOINT_FORCE_AT) setImmediate(() => this.checkpoint(true)); }
  }

  /** The rows of one commit, with what each was before (for the undo). Returns whether a thread's permission fields
   * changed. A thread that left its owner's list keeps its row, marked deleted, unless the same commit writes it under
   * another owner; only an owner a person deleted has its rows removed, under its tombstone. */
  private writeRows(db: DatabaseSync, plans: readonly FilePlan[], undo: UndoRecord): boolean {
    const select = db.prepare("SELECT owner_kind, owner_id, seq, record FROM threads WHERE thread_id = ?");
    const upsert = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id, seq = excluded.seq, record = excluded.record");
    const reseq = db.prepare("UPDATE threads SET seq = ? WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?");
    const markDeleted = db.prepare("UPDATE threads SET record = json_set(record, '$.deletedAt', ?) WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?");
    const seen = new Set<string>(), now = Date.now();
    const before = (id: string): Prev | undefined => {
      const prev = select.get(id) as Prev | undefined;
      if (!seen.has(id)) {
        seen.add(id);
        undo.rows.push({ id, prev: prev ? { kind: prev.owner_kind, owner: prev.owner_id, seq: prev.seq, record: prev.record } : null });
      }
      return prev;
    };
    const ops: RowOp[] = plans.flatMap((plan) => plan.ops);
    const written = new Set(ops.filter((op) => op.op === "upsert").map((op) => op.id));
    let permission = false;
    for (const op of ops) {
      if (op.op === "delete" && written.has(op.id)) continue;
      const prev = before(op.id);
      if (op.op === "upsert") {
        upsert.run(op.id, op.kind, op.owner, op.seq, op.record);
        if (permissionChanged(prev?.record, op.record)) permission = true;
      } else if (op.op === "seq") reseq.run(op.seq, op.id, op.kind, op.owner);
      else markDeleted.run(now, op.id, op.kind, op.owner);
    }
    const tombstone = db.prepare("SELECT at FROM tombstones WHERE kind = ? AND id = ?");
    for (const plan of plans) {
      const kind = plan.kind;
      for (const id of plan.absent) {
        if (!this.gone.has(`${kind}:${id}`)) {
          this.log(`thread rows: ${kind} ${id} left the list without being deleted by a person; its conversations are kept in the database`);
          continue;
        }
        for (const row of db.prepare("SELECT thread_id FROM threads WHERE owner_kind = ? AND owner_id = ?").all(kind, id) as { thread_id: string }[]) before(row.thread_id);
        undo.tombstones.push({ kind, id, prevAt: (tombstone.get(kind, id) as { at: number } | undefined)?.at ?? null });
        db.prepare("DELETE FROM threads WHERE owner_kind = ? AND owner_id = ?").run(kind, id);
        db.prepare("INSERT INTO tombstones(kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = excluded.at").run(kind, id, now);
        permission = true;
      }
      for (const id of plan.created) {
        const at = (tombstone.get(kind, id) as { at: number } | undefined)?.at;
        if (at === undefined) continue;
        undo.tombstones.push({ kind, id, prevAt: at });
        db.prepare("DELETE FROM tombstones WHERE kind = ? AND id = ?").run(kind, id);
      }
    }
    return permission;
  }

  private previousText(file: RowFile): string | null {
    const known = this.fileText[file];
    if (known !== undefined) return known;
    try { return readFileSync(this.paths[file], "utf8"); } catch { return null; }
  }

  /** Step 2: each changed file is renamed into place and its folder synced. When a write fails, the files are looked
   * at as a start would (resolveUndo): a rename that took effect before the failure is accepted and the save stands;
   * otherwise the save is put back by the compensating commit and this throws. If that fails too, `undo` stays
   * committed and is settled before the next commit. Returns whether the pending hashes still wait to be accepted. */
  private rename(db: DatabaseSync, undo: UndoRecord, texts: ReadonlyMap<RowFile, string>): boolean {
    try {
      for (const { file } of undo.files) {
        if (flippedFaults.failRename === "any" || flippedFaults.failRename === file) {
          flippedFaults.failRename = null;
          throw Object.assign(new Error(`injected ${file}.json rename failure`), { code: "ENOSPC" });
        }
        writeRecordsFile(this.paths[file], texts.get(file)!);
        flippedFaults.afterRename?.(file);
      }
      return true;
    } catch (error) {
      this.counts.jsonWriteFailures++;
      this.undoOutstanding = true;
      let outcome: "accepted" | "undone" | undefined;
      try {
        if (flippedFaults.failCompensate) {
          flippedFaults.failCompensate = false;
          throw sqliteFault(13);
        }
        const settled = resolveUndo(db, (file) => this.paths[file], this.generation);
        if (settled) {
          outcome = settled.outcome;
          this.generation = settled.generation;
          if (outcome === "undone") this.writeGeneration(false);
        }
        this.undoOutstanding = false;
      } catch (again) {
        this.log(`thread rows: a registry file could not be written and the save could not be put back at once (${sqliteReason(again)}); it is put back before the next save, or at the next start`);
      }
      if (outcome === "accepted") return false;
      throw error;
    }
  }

  /** The compensating commit. Returns whether it took effect. */
  private putBack(db: DatabaseSync, undo: UndoRecord): boolean {
    try {
      if (flippedFaults.failCompensate) {
        flippedFaults.failCompensate = false;
        throw sqliteFault(13);
      }
      this.generation = applyUndo(db, undo, this.generation);
      this.writeGeneration(false);
      return true;
    } catch (error) {
      this.log(`thread rows: a save could not be put back (${sqliteReason(error)})`);
      return false;
    }
  }

  /** Step 3: the pending hashes are accepted and `undo` deleted. A failure leaves `undo` committed. */
  private accept(db: DatabaseSync, undo: UndoRecord): void {
    try {
      if (flippedFaults.failAccept) {
        flippedFaults.failAccept = false;
        throw sqliteFault(13);
      }
      db.exec("BEGIN IMMEDIATE");
      for (const entry of undo.files) acceptHash(db, entry.file, entry.pendingHash);
      deleteMeta(db, "undo");
      db.exec("COMMIT");
    } catch (error) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      this.undoOutstanding = true;
      this.log(`thread rows: a written registry file could not be marked accepted (${sqliteReason(error)}); it is settled before the next save, or at the next start`);
    }
  }

  /** Step 5: a committed `undo` is settled before any other commit. Throws when it cannot be. */
  private settle(db: DatabaseSync): void {
    const settled = resolveUndo(db, (file) => this.paths[file], this.generation);
    if (settled) {
      this.generation = settled.generation;
      if (settled.outcome === "undone") this.writeGeneration(false);
    }
    this.undoOutstanding = false;
  }

  /** What memory knows after a save of `entry` took effect. */
  private settled(entry: Entry | null, narrow: boolean, plan: FilePlan, text?: string): void {
    const kind = plan.kind, file = plan.file;
    for (const id of plan.absent) this.held.delete(`${kind}:${id}`);
    for (const [id, held] of plan.next) this.held.set(`${kind}:${id}`, held);
    this.order[file] = plan.order;
    if (text !== undefined) { this.fileText[file] = text; this.rewrite.delete(file); }
    if (plan.absent.some((id) => !this.gone.has(`${kind}:${id}`))) this.counts.orphanOwners = countOrphanOwners(this.open(), new Set(this.held.keys()));
    if (!this.rewrite.size && this.loaded.size === 2) this.accepted = false;
    if (!entry) return;
    if (!entry.current) { this.live[file] = undefined; return; }
    this.live[file] = entry.owners.slice();
    for (const key of Array.from(this.named.keys())) if (key.startsWith(`${kind}:`) && (!narrow || plan.next.has(key.slice(kind.length + 1)))) this.named.delete(key);
    if (narrow) this.scheduleWholePass();
    else if (file === "bots" && this.wholePassTimer) { clearTimeout(this.wholePassTimer); this.wholePassTimer = null; }
  }

  private scheduleWholePass(): void {
    if (this.wholePassTimer || !this.wholePass) return;
    this.wholePassTimer = setTimeout(() => this.runWholePass(), WHOLE_PASS_AFTER_MS);
    this.wholePassTimer.unref?.();
  }

  /** The whole pass a narrowed save owes: writes any change no save named, and counts it as repaired. */
  runWholePass(): void {
    if (this.wholePassTimer) clearTimeout(this.wholePassTimer);
    this.wholePassTimer = null;
    if (!this.wholePass || !this.opened) return;
    this.comparing = true;
    try { this.wholePass(); } catch (error) { console.error("thread rows: the whole pass failed; the next save tries again", error); } finally { this.comparing = false; }
  }

  /** Writes registry.generation for the database as it is now. Never throws; returns whether it was written. */
  private writeGeneration(sync: boolean): boolean {
    if (!this.opened) return false;
    try {
      writeGenerationFile(this.dataDir, { database: this.opened.databaseId, generation: this.generation, ...(this.accepted ? { accepted: this.generation, ...(this.acceptedFor ? { for: this.acceptedFor } : {}) } : {}) }, sync);
      return true;
    } catch (error) {
      if (this.counts.generationWriteFailures++ === 0) this.log(`thread rows: registry.generation could not be written (${error instanceof Error ? error.message : String(error)})`);
      return false;
    }
  }

  private walSize(): number {
    try { return statSync(`${registryDbPath(this.dataDir)}-wal`).size; } catch { return 0; }
  }

  /** A PASSIVE checkpoint when the log is over 1 MB and no commit came in the last second, or at once (`force`: the log
   * reached 16 MB). Automatic checkpoints are off, so no save pays for one (section 2). */
  checkpoint(force: boolean): void {
    const db = this.opened?.db;
    if (!db || db.isTransaction) return;
    if (!force && (this.walSize() <= CHECKPOINT_ABOVE || Date.now() - this.lastCommitAt < 1000)) return;
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); this.counts.checkpoints++; } catch {}
  }

  /** When a person deleted this thread of this owner, if its row is kept, marked deleted: what lets a reader tell
   * "deleted" from "never there" after a restart (section 13). Undefined for a live thread, another owner's, or none. */
  deletedThreadAt(owner: RegistryOwner, threadId: string): number | undefined {
    try {
      const row = this.open().prepare("SELECT deleted_at FROM threads WHERE thread_id = ? AND owner_kind = ? AND owner_id = ?").get(threadId, owner.kind, owner.id) as { deleted_at: unknown } | undefined;
      return typeof row?.deleted_at === "number" ? row.deleted_at : undefined;
    } catch {
      return undefined;
    }
  }

  health(): FlippedHealthCounts {
    const db = this.opened?.db;
    const rows = db ? Number((db.prepare("SELECT COUNT(*) AS n FROM threads WHERE deleted_at IS NULL").get() as { n: number }).n) : 0;
    return { layout: this.layout, generation: this.generation, rows, ...this.counts };
  }

  /** Stops for good (a newer Store took over the folder): the database is let go of, no whole pass runs from this
   * Store's memory, and a later save through this registry throws instead of writing beside the newer one. */
  retire(): void {
    if (this.wholePassTimer) clearTimeout(this.wholePassTimer);
    this.wholePassTimer = null;
    this.wholePass = null;
    this.close();
    this.retired = true;
  }

  /** Lets go of the database (the maintenance flush, shutdown). A whole pass still owed runs first; the next save opens
   * the database again before it returns, or throws. */
  close(): void {
    if (this.wholePassTimer) this.runWholePass();
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    const db = this.opened?.db;
    if (!db) return;
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    // PASSIVE never waits: a reader (the Cloud stage's snapshot) must not hold up the maintenance flush or shutdown.
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); this.counts.checkpoints++; } catch {}
    try { db.close(); } catch {}
    this.opened = null;
  }
}
