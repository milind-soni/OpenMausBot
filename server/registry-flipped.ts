// Stage (c2) reader/writer for a flipped registry folder (docs/design/threads-in-sqlite.md, section 4 (c2)).
// Kept as its own class separate from stage (b)'s RowRegistry: rows commit synchronously with synchronous=FULL inside
// the save, and failures throw so commitRegistryChange rolls back memory. No deferred flush, no discard/reset path.
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { OwnedFile, renameWithRetry } from "./atomic.ts";
import { foldIdentity, scanFileTexts, type OwnerText } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { serverVersion } from "./environment.ts";
import { damagedDatabase, quickCheck, REGISTRY_DB, registryDbPath, sqliteReason } from "./registry-db.ts";
import {
  copyUnacceptedFile, countTranscriptsWithoutRows, deleteMeta, drainSliced, FLIPPED_MAX_VERSION, FLIPPED_PRAGMAS,
  FLIPPED_SCHEMA, flippedFaults, getMeta, getMetaJson, hashFileText, hasPermissionChange, readGenerationFile,
  readHistoryEntries, recordChangedPermission, recordGeneration, REGISTRY_GENERATION_FILE,
  RegistryLoadError, serializeStrippedBots, serializeStrippedGroups, setMeta, stripThreadsIn,
  syncDir, writeGenerationFile, writeHistoryEntries,
  type FlippedHealthCounts, type HeldOwner, type RegistryRecoveryChoice, type UndoRecord, type UndoRowDelta,
  type UndoTombstoneDelta,
} from "./registry-flipped-io.ts";
import { plan, ROW_KIND, type OwnerKind, type RowFile } from "./registry-rows.ts";
import { BOT_PERSISTENCE, BOTS_FILE, GROUPS_FILE, persistedTask, ROOM_PERSISTENCE, type RegistryDurability, type RegistryOwner, type RegistryStore } from "./registry-store.ts";
import { batchSaves, saveLater, saveSoon } from "./save-batch.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

export {
  flippedFaults, REGISTRY_GENERATION_FILE, REGISTRY_STOP_EXIT_CODE, REGISTRY_STOP_FILE, RegistryLoadError,
  writeGenerationFile,
  type FlippedHealthCounts, type RegistryRecoveryChoice, type RegistryRecoveryChoiceId, type RegistryStopReason,
} from "./registry-flipped-io.ts";

export class FlippedRegistry implements RegistryStore {
  private readonly dataDir: string;
  private readonly botsPath: string;
  private readonly groupsPath: string;
  private readonly botsFile: OwnedFile;
  private readonly groupsFile: OwnedFile;
  private readonly memory: () => { bots: readonly BotRecord[]; groups: readonly GroupRecord[] };
  private db: DatabaseSync | null = null;
  private databaseId = "";
  private generation = 0;
  private layout: "rows" | "flipping" = "rows";
  private readonly held = new Map<string, HeldOwner>();
  private readonly lastFileText: Partial<Record<RowFile, string>> = {};
  private readonly pendingRecordWrite = new Set<RowFile>();
  private readonly pendingDeletedOwners: { kind: OwnerKind; id: string }[] = [];
  private readonly pendingDeletedThreads: { kind: OwnerKind; ownerId: string; threadIds: string[] }[] = [];
  private batchDepth = 0;
  private readonly batchDirty = new Set<RowFile>();

  private commits = 0;
  private jsonWriteFailures = 0;
  private unacceptedFiles = 0;
  private orphanOwners = 0;
  private transcriptsWithoutRows = 0;
  private loadedFiles = new Set<RowFile>();
  private validatedStart = false;

  constructor(
    memory: () => { bots: readonly BotRecord[]; groups: readonly GroupRecord[] },
    options: { dataDir?: string; version?: string } = {},
  ) {
    this.memory = memory;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.botsPath = this.dataDir === DATA_DIR ? BOTS_FILE : join(this.dataDir, "bots.json");
    this.groupsPath = this.dataDir === DATA_DIR ? GROUPS_FILE : join(this.dataDir, "groups.json");
    this.botsFile = new OwnedFile(this.botsPath, { mode: 0o600 });
    this.groupsFile = new OwnedFile(this.groupsPath, { mode: 0o600 });
    void (options.version ?? serverVersion());
  }

  private ownerKey(kind: OwnerKind, id: string): string {
    return `${kind}:${id}`;
  }

  private filePath(file: RowFile): string {
    return file === "bots" ? this.botsPath : this.groupsPath;
  }

  private ownedFile(file: RowFile): OwnedFile {
    return file === "bots" ? this.botsFile : this.groupsFile;
  }

  /** Opens registry.db without creating or deleting it. If the folder is a workspace restore (all non-DM records
   * carry inline tasks and none carry threadsIn) and the DB is missing/damaged, creates and imports from the JSON. */
  private ensureOpen(): DatabaseSync {
    if (this.db) return this.db;
    const dbPath = registryDbPath(this.dataDir);
    const dbMissing = !existsSync(dbPath);
    if (dbMissing) {
      if (this.canCreateAndImport()) {
        return this.createAndImportFromInline();
      }
      throw new RegistryLoadError(
        "db_missing_or_damaged",
        `OpenMausBot startup failed: ${REGISTRY_DB} is missing in ${this.dataDir}, and the registry records expect threads in SQLite. Nothing was deleted.`,
        this.choicesForMissingOrDamaged(),
      );
    }

    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath);
      db.exec(FLIPPED_PRAGMAS);
      const qc = quickCheck(db);
      if (qc !== "ok") {
        db.close();
        throw new Error(`quick_check failed: ${qc}`);
      }
    } catch (error) {
      if (this.canCreateAndImport() && damagedDatabase(error)) {
        return this.createAndImportFromInline();
      }
      throw new RegistryLoadError(
        "db_missing_or_damaged",
        `OpenMausBot startup failed: ${REGISTRY_DB} in ${this.dataDir} could not be opened (${sqliteReason(error)}). Nothing was deleted.`,
        this.choicesForMissingOrDamaged(),
      );
    }

    try {
      const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
      if (version > FLIPPED_MAX_VERSION) {
        db.close();
        throw new RegistryLoadError(
          "db_unknown_version",
          `OpenMausBot startup failed: ${REGISTRY_DB} has schema version ${version}, newer than this version supports (${FLIPPED_MAX_VERSION}). Nothing was changed.`,
          this.choicesForMissingOrDamaged(),
        );
      }
      const rawLayout = getMeta(db, "layout");
      let layout = rawLayout;
      if (rawLayout !== null) {
        try {
          const decoded = JSON.parse(rawLayout);
          if (typeof decoded === "string") layout = decoded;
        } catch {}
      }
      if (layout !== "rows" && layout !== "flipping") {
        db.close();
        throw new RegistryLoadError(
          "db_unexpected_layout",
          `OpenMausBot startup failed: ${REGISTRY_DB} has layout "${layout ?? "none"}" on a folder whose records expect rows. Nothing was deleted.`,
          this.choicesForMissingOrDamaged(),
        );
      }
      this.layout = layout;
      this.databaseId = getMeta(db, "database_id") ?? "";
      if (!this.databaseId) {
        this.databaseId = randomUUID();
        setMeta(db, "database_id", this.databaseId);
      }
      this.generation = Number(getMeta(db, "generation") ?? "0") || 0;
      this.db = db;
      this.resolveOutstandingUndo(db);
      return db;
    } catch (error) {
      if (error instanceof RegistryLoadError) throw error;
      try { db.close(); } catch {}
      throw new RegistryLoadError(
        "db_missing_or_damaged",
        `OpenMausBot startup failed: ${REGISTRY_DB} failed validation (${sqliteReason(error)}). Nothing was deleted.`,
        this.choicesForMissingOrDamaged(),
      );
    }
  }

  private choicesForMissingOrDamaged(): RegistryRecoveryChoice[] {
    const choices: RegistryRecoveryChoice[] = [
      { id: "restore-copy", label: "Restore the newest saved copy", description: "Restores from registry-backups/, moving the current database aside.", recommended: true },
      { id: "before-rows", label: "Start from the last full copy", description: "Restores bots.before-rows.json (older copy taken before the flip)." },
    ];
    if (this.anyFileHasInlineTasks()) {
      choices.push({ id: "take-inline", label: "Start from the threads in bots.json", description: "Rebuilds registry.db from inline threads present in bots.json." });
    }
    return choices;
  }

  private choicesForOlderRows(gap?: number): RegistryRecoveryChoice[] {
    return [
      { id: "restore-copy", label: "Restore the newest saved copy", description: "Restores a saved copy from registry-backups/." },
      {
        id: "keep-rows",
        label: "Keep the threads as they are",
        description: gap !== undefined
          ? `Continues with the current database (${gap} change${gap === 1 ? "" : "s"} behind the last recorded generation); keeps replaced files as copies.`
          : "Continues with the current database; threads newer than the rows are lost and the file is kept as a copy.",
        recommended: gap !== undefined,
      },
    ];
  }

  private anyFileHasInlineTasks(): boolean {
    for (const file of ["bots", "groups"] as const) {
      const p = this.filePath(file);
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8"));
        if (Array.isArray(parsed) && parsed.some((r) => r && typeof r === "object" && Array.isArray((r as Record<string, unknown>).tasks))) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  /** Workspace restore: every existing bot and non-DM room record carries inline `tasks`, and none carries `threadsIn`. */
  private canCreateAndImport(): boolean {
    let anyExists = false;
    for (const file of ["bots", "groups"] as const) {
      const p = this.filePath(file);
      if (!existsSync(p)) continue;
      anyExists = true;
      try {
        const raw = JSON.parse(readFileSync(p, "utf8"));
        if (!Array.isArray(raw)) return false;
        for (const item of raw) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if ("threadsIn" in rec && rec.threadsIn !== undefined) return false;
          const exempt = file === "groups" && rec.dm === true;
          if (!exempt && !Array.isArray(rec.tasks)) return false;
        }
      } catch {
        return false;
      }
    }
    return anyExists;
  }

  private createAndImportFromInline(): DatabaseSync {
    const dbPath = registryDbPath(this.dataDir);
    if (existsSync(dbPath)) {
      const stamp = Math.floor(Date.now());
      let dest = `${dbPath}.damaged-${stamp}`;
      for (let i = 1; existsSync(dest); i++) dest = `${dbPath}.damaged-${stamp}-${i}`;
      renameWithRetry(dbPath, dest);
    }
    closeSync(openSync(dbPath, "a", 0o600));
    try { chmodSync(dbPath, 0o600); } catch {}
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(FLIPPED_PRAGMAS);
      db.exec("BEGIN IMMEDIATE");
      db.exec(FLIPPED_SCHEMA);
      const dbId = randomUUID();
      setMeta(db, "database_id", dbId);
      setMeta(db, "layout", "rows");
      setMeta(db, "generation", "1");
      const insert = db.prepare("INSERT OR REPLACE INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
      for (const file of ["bots", "groups"] as const) {
        const p = this.filePath(file);
        if (!existsSync(p)) continue;
        const text = readFileSync(p, "utf8");
        const owners = drainSliced(scanFileTexts(text));
        const kind = ROW_KIND[file];
        for (const owner of owners) {
          const ids = owner.ids ?? [];
          const texts = owner.tasks ?? [];
          for (let i = 0; i < ids.length; i++) {
            if (ids[i] && texts[i]) insert.run(ids[i]!, kind, owner.id, i, texts[i]!);
          }
        }
        writeHistoryEntries(db, file, [{ hash: foldIdentity(owners), state: "accepted" }]);
      }
      // Record orphan baseline from messages.db for threads not in registry.db.
      this.seedOrphanBaseline(db);
      db.exec("PRAGMA user_version = 3");
      db.exec("COMMIT");
      this.databaseId = dbId;
      this.generation = 1;
      this.layout = "rows";
      this.db = db;
      writeGenerationFile(this.dataDir, { databaseId: dbId, generation: 1 }, true);
      return db;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      try { db.close(); } catch {}
      throw new RegistryLoadError(
        "db_missing_or_damaged",
        `OpenMausBot startup failed: could not import restored threads into ${REGISTRY_DB} (${sqliteReason(error)}).`,
        this.choicesForMissingOrDamaged(),
      );
    }
  }

  private seedOrphanBaseline(db: DatabaseSync): void {
    const messagesPath = join(this.dataDir, "messages.db");
    if (!existsSync(messagesPath)) return;
    let mdb: DatabaseSync | null = null;
    try {
      mdb = new DatabaseSync(messagesPath, { readOnly: true, timeout: 1000 });
      const hasTable = mdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
      if (!hasTable) return;
      const msgThreads = mdb.prepare("SELECT DISTINCT thread_id FROM messages").all() as { thread_id: string }[];
      const known = new Set((db.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[]).map((r) => r.thread_id));
      const now = Date.now();
      const ins = db.prepare("INSERT OR IGNORE INTO tombstones(kind, id, at) VALUES ('orphan', ?, ?)");
      for (const { thread_id } of msgThreads) {
        if (!known.has(thread_id)) ins.run(thread_id, now);
      }
    } catch {
    } finally {
      try { mdb?.close(); } catch {}
    }
  }

  /** Step 5 / startup undo resolution: compares each file named in `undo` against its pending hash. */
  private resolveOutstandingUndo(db: DatabaseSync): void {
    const undo = getMetaJson<UndoRecord>(db, "undo");
    if (!undo) return;

    const matches = undo.files.map((entry) => {
      const p = this.filePath(entry.file);
      if (!existsSync(p)) return false;
      try {
        return hashFileText(readFileSync(p, "utf8")) === entry.pendingHash;
      } catch {
        return false;
      }
    });

    const allEqual = matches.every(Boolean);
    const noneEqual = matches.every((m) => !m);

    if (allEqual) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const entry of undo.files) {
          const hist = readHistoryEntries(db, entry.file).map((h) =>
            h.hash === entry.pendingHash ? { ...h, state: "accepted" as const } : h,
          );
          writeHistoryEntries(db, entry.file, hist);
        }
        deleteMeta(db, "undo");
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw new RegistryLoadError(
          "undo_resolution_failed",
          `OpenMausBot startup failed: could not finalize pending registry commit (${sqliteReason(error)}).`,
          this.choicesForMissingOrDamaged(),
        );
      }
      return;
    }

    if (!noneEqual) {
      // Multi-file save where one rename landed and the other did not: restore the already-renamed file first.
      for (let i = 0; i < undo.files.length; i++) {
        if (!matches[i]) continue;
        const entry = undo.files[i]!;
        if (entry.previousText !== null) {
          try {
            this.ownedFile(entry.file).write(entry.previousText);
            syncDir(this.dataDir);
          } catch (error) {
            throw new RegistryLoadError(
              "undo_resolution_failed",
              `OpenMausBot startup failed: could not restore ${entry.file}.json while resolving an incomplete save (${error instanceof Error ? error.message : String(error)}).`,
              this.choicesForMissingOrDamaged(),
            );
          }
        }
      }
    }

    this.applyUndoCommit(db, undo);
  }

  private applyUndoCommit(db: DatabaseSync, undo: UndoRecord): void {
    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id, seq = excluded.seq, record = excluded.record");
      const del = db.prepare("DELETE FROM threads WHERE thread_id = ?");
      for (const delta of undo.rows) {
        if (delta.prev === null) del.run(delta.id);
        else upsert.run(delta.id, delta.kind, delta.owner, delta.prev.seq, delta.prev.record);
      }
      const insTomb = db.prepare("INSERT INTO tombstones(kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = excluded.at");
      const delTomb = db.prepare("DELETE FROM tombstones WHERE kind = ? AND id = ?");
      for (const t of undo.tombstones) {
        if (t.prevAt === null) delTomb.run(t.kind, t.id);
        else insTomb.run(t.kind, t.id, t.prevAt);
      }
      for (const entry of undo.files) {
        const hist = readHistoryEntries(db, entry.file).filter((h) => !(h.hash === entry.pendingHash && h.state === "pending"));
        writeHistoryEntries(db, entry.file, hist);
      }
      setMeta(db, "generation", String(undo.prevGeneration));
      deleteMeta(db, "undo");
      db.exec("COMMIT");
      this.generation = undo.prevGeneration;
      writeGenerationFile(this.dataDir, { databaseId: this.databaseId, generation: this.generation }, false);
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  private checkEvidence(db: DatabaseSync): void {
    if (this.validatedStart) return;
    this.validatedStart = true;

    // Evidence 3: registry.generation matches this database_id with a higher generation.
    const genFile = readGenerationFile(this.dataDir);
    if (genFile && genFile.databaseId === this.databaseId && genFile.generation > this.generation) {
      const gap = genFile.generation - this.generation;
      throw new RegistryLoadError(
        "evidence_newer_generation",
        `OpenMausBot startup failed: ${REGISTRY_DB} is ${gap} change${gap === 1 ? "" : "s"} behind the last one recorded in ${REGISTRY_GENERATION_FILE}. Nothing was deleted.`,
        this.choicesForOlderRows(gap),
        gap,
      );
    }

    this.transcriptsWithoutRows = countTranscriptsWithoutRows(this.dataDir, db);
    this.recomputeOrphanOwners(db);
  }

  private recomputeOrphanOwners(db: DatabaseSync): void {
    const fileOwnerKeys = new Set<string>();
    for (const file of ["bots", "groups"] as const) {
      const p = this.filePath(file);
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8"));
        if (!Array.isArray(parsed)) continue;
        const kind = ROW_KIND[file];
        for (const item of parsed) {
          if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
            fileOwnerKeys.add(this.ownerKey(kind, (item as { id: string }).id));
          }
        }
      } catch {}
    }
    const tombstoned = new Set(
      (db.prepare("SELECT kind, id FROM tombstones WHERE kind IN ('bot', 'group')").all() as { kind: OwnerKind; id: string }[])
        .map((r) => this.ownerKey(r.kind, r.id)),
    );
    const dbOwners = db.prepare("SELECT DISTINCT owner_kind, owner_id FROM threads").all() as { owner_kind: OwnerKind; owner_id: string }[];
    let orphans = 0;
    for (const { owner_kind, owner_id } of dbOwners) {
      const key = this.ownerKey(owner_kind, owner_id);
      if (!fileOwnerKeys.has(key) && !tombstoned.has(key)) orphans++;
    }
    this.orphanOwners = orphans;
  }

  private loadFile<T extends { id: string; threadId?: string; tasks?: unknown[]; dm?: boolean }>(file: RowFile): T[] {
    const db = this.ensureOpen();
    this.checkEvidence(db);

    const filePath = this.filePath(file);
    const kind = ROW_KIND[file];
    if (!existsSync(filePath)) {
      this.loadedFiles.add(file);
      return [];
    }

    const rawText = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (!Array.isArray(parsed)) throw new Error(`${file}.json did not parse as an array`);
    this.lastFileText[file] = rawText;

    const tombstonedOwners = new Set(
      (db.prepare("SELECT id FROM tombstones WHERE kind = ?").all(kind) as { id: string }[]).map((r) => r.id),
    );

    // Hash history check.
    const fileHash = hashFileText(rawText);
    const history = readHistoryEntries(db, file);
    const knownHash = history.some((h) => h.hash === fileHash);
    const hasInlineTasks = parsed.some((item) => item && typeof item === "object" && Array.isArray((item as Record<string, unknown>).tasks));
    if (!knownHash) {
      const copy = copyUnacceptedFile(filePath);
      this.unacceptedFiles++;
      console.warn(`[registry-flipped] ${file}.json hash is not in history; keeping rows and saving unaccepted copy${copy ? ` at ${copy}` : ""}`);
    }

    // Evidence 2: highest threadsIn.generation > db generation.
    let maxRecordGen = 0;
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const g = recordGeneration(item as Record<string, unknown>);
      if (g !== null && g > maxRecordGen) maxRecordGen = g;
    }
    if (maxRecordGen > this.generation) {
      const gap = maxRecordGen - this.generation;
      throw new RegistryLoadError(
        "evidence_newer_record",
        `OpenMausBot startup failed: ${file}.json carries generation ${maxRecordGen}, ahead of ${REGISTRY_DB} (${this.generation}). Nothing was deleted.`,
        this.choicesForOlderRows(gap),
        gap,
      );
    }

    // If an older release wrote inline tasks into a flipped file, import any thread id that has no row at all.
    if (hasInlineTasks && this.layout === "rows") {
      this.importMissingInlineThreads(db, kind, parsed as Record<string, unknown>[], tombstonedOwners);
    }

    // Load all rows for this kind (including deleted_at for active-thread presence check, excluding deleted_at from live tasks).
    const allRows = db.prepare(
      "SELECT thread_id, owner_id, seq, record, deleted_at FROM threads WHERE owner_kind = ? ORDER BY owner_id, seq",
    ).all(kind) as { thread_id: string; owner_id: string; seq: number; record: string; deleted_at: unknown }[];

    const liveByOwner = new Map<string, { id: string; seq: number; record: string; parsed: unknown }[]>();
    const presentThreadIds = new Map<string, Set<string>>();
    for (const row of allRows) {
      let present = presentThreadIds.get(row.owner_id);
      if (!present) presentThreadIds.set(row.owner_id, present = new Set());
      present.add(row.thread_id);
      if (row.deleted_at !== null && row.deleted_at !== undefined) continue;
      let list = liveByOwner.get(row.owner_id);
      if (!list) liveByOwner.set(row.owner_id, list = []);
      list.push({ id: row.thread_id, seq: row.seq, record: row.record, parsed: JSON.parse(row.record) });
    }

    const result: T[] = [];
    for (const rawItem of parsed) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const rec = rawItem as T & Record<string, unknown>;
      if (typeof rec.id !== "string") continue;
      if (tombstonedOwners.has(rec.id)) continue;

      const isDmRoom = file === "groups" && rec.dm === true;
      // Evidence 1: active threadId must exist in rows (including soft-deleted rows) for non-DM owners.
      if (!isDmRoom && typeof rec.threadId === "string" && rec.threadId.length > 0) {
        const ownerPresent = presentThreadIds.get(rec.id);
        if (!ownerPresent || !ownerPresent.has(rec.threadId)) {
          throw new RegistryLoadError(
            "evidence_missing_active_thread",
            `OpenMausBot startup failed: ${kind} "${rec.id}" points to active thread "${rec.threadId}", which is missing from ${REGISTRY_DB}. Nothing was deleted.`,
            this.choicesForOlderRows(),
          );
        }
      }

      const cleaned = stripThreadsIn(rec);
      if (isDmRoom) {
        result.push(cleaned);
        continue;
      }

      const ownerRows = liveByOwner.get(rec.id) ?? [];
      this.held.set(this.ownerKey(kind, rec.id), {
        ids: ownerRows.map((r) => r.id),
        texts: ownerRows.map((r) => r.record),
        seqs: ownerRows.map((r) => r.seq),
      });
      result.push({ ...cleaned, tasks: ownerRows.map((r) => r.parsed) } as T);
    }

    this.loadedFiles.add(file);
    return result;
  }

  private importMissingInlineThreads(db: DatabaseSync, kind: OwnerKind, records: Record<string, unknown>[], tombstonedOwners: Set<string>): void {
    const existingIds = new Set(
      (db.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[]).map((r) => r.thread_id),
    );
    const tombstonedThreads = new Set(
      (db.prepare("SELECT id FROM tombstones WHERE kind = 'thread'").all() as { id: string }[]).map((r) => r.id),
    );
    const maxSeqStmt = db.prepare("SELECT COALESCE(MAX(seq), -1) AS m FROM threads WHERE owner_kind = ? AND owner_id = ?");
    const insert = db.prepare("INSERT OR IGNORE INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
    const toInsert: { id: string; ownerId: string; seq: number; text: string }[] = [];

    for (const rec of records) {
      const ownerId = typeof rec.id === "string" ? rec.id : null;
      if (!ownerId || tombstonedOwners.has(ownerId) || !Array.isArray(rec.tasks)) continue;
      let nextSeq = Number((maxSeqStmt.get(kind, ownerId) as { m: number }).m) + 1;
      for (const task of rec.tasks) {
        if (!task || typeof task !== "object") continue;
        const tid = (task as { threadId?: unknown }).threadId;
        if (typeof tid !== "string" || existingIds.has(tid) || tombstonedThreads.has(tid)) continue;
        const normalized = kind === "bot" ? persistedTask(task as never) : task;
        toInsert.push({ id: tid, ownerId, seq: nextSeq++, text: JSON.stringify(normalized) });
        existingIds.add(tid);
      }
    }

    if (toInsert.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of toInsert) insert.run(row.id, kind, row.ownerId, row.seq, row.text);
      this.generation++;
      setMeta(db, "generation", String(this.generation));
      db.exec("COMMIT");
      this.commits++;
      writeGenerationFile(this.dataDir, { databaseId: this.databaseId, generation: this.generation }, false);
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  loadBots(): BotRecord[] {
    return this.loadFile<BotRecord>("bots");
  }

  loadGroups(): GroupRecord[] {
    return this.loadFile<GroupRecord>("groups");
  }

  writeBots(bots: readonly BotRecord[], _current: boolean): void {
    this.commitFile("bots", bots);
  }

  writeGroups(groups: readonly GroupRecord[]): void {
    this.commitFile("groups", groups);
  }

  upsertThread(owner: RegistryOwner & { kind: "bot" }, threadId: string | undefined, durability: RegistryDurability, write: () => void): void;
  upsertThread(owner: RegistryOwner & { kind: "group" }, threadId: string | undefined, durability: Exclude<RegistryDurability, "later">, write: () => void): void;
  upsertThread(owner: RegistryOwner, threadId: string | undefined, durability: RegistryDurability, write: () => void): void {
    this.upsertThreads(owner as never, threadId === undefined ? undefined : [threadId], durability as never, write);
  }

  upsertThreads(owner: RegistryOwner & { kind: "bot" }, threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void;
  upsertThreads(owner: RegistryOwner & { kind: "group" }, threadIds: readonly string[] | undefined, durability: Exclude<RegistryDurability, "later">, write: () => void): void;
  upsertThreads(owner: RegistryOwner, _threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void {
    const file: RowFile = owner.kind === "bot" ? "bots" : "groups";
    if (durability === "later") {
      saveLater(`${this.filePath(file)}:flipped`, () => write());
      return;
    }
    if (durability === "pass") {
      if (this.batchDepth > 0) {
        this.batchDirty.add(file);
        return;
      }
      saveSoon(this.ownedFile(file), () => write());
      return;
    }
    write();
  }

  changedInPlace(owner: RegistryOwner, _threadId?: string): void {
    const file: RowFile = owner.kind === "bot" ? "bots" : "groups";
    this.pendingRecordWrite.add(file);
  }

  deleteThreads(owner: RegistryOwner, threadIds: readonly string[], write: () => void): void {
    this.pendingDeletedThreads.push({ kind: owner.kind, ownerId: owner.id, threadIds: [...threadIds] });
    try {
      write();
    } finally {
      this.pendingDeletedThreads.length = 0;
    }
  }

  deleteOwner(owner: RegistryOwner, write: () => void): void {
    this.pendingDeletedOwners.push({ kind: owner.kind, id: owner.id });
    try {
      write();
    } finally {
      this.pendingDeletedOwners.length = 0;
    }
  }

  batch<T>(run: () => T): T {
    this.batchDepth++;
    try {
      return batchSaves(run);
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty.size > 0) {
        const dirty = [...this.batchDirty];
        this.batchDirty.clear();
        const mem = this.memory();
        for (const file of dirty) {
          if (file === "bots") this.commitFile("bots", mem.bots);
          else this.commitFile("groups", mem.groups);
        }
      }
    }
  }

  /** Commits row changes and (only when owner records changed) JSON record changes in the single flipped write order. */
  private commitFile(file: RowFile, owners: readonly (BotRecord | GroupRecord)[]): void {
    const db = this.ensureOpen();
    this.resolveOutstandingUndo(db);
    const kind = ROW_KIND[file];
    const persistence = file === "bots" ? BOT_PERSISTENCE : ROOM_PERSISTENCE;

    // 1. Plan row diffs against `this.held`.
    const ops: { op: "upsert" | "seq" | "delete" | "deleteOwner" | "clear"; id?: string; kind?: OwnerKind; owner?: string; seq?: number; record?: string }[] = [];
    const nextHeld = new Map<string, HeldOwner>();
    const counts = { duplicates: 0 };
    const currentOwnerIds = new Set<string>();
    let permissionChanged = false;

    for (const owner of owners) {
      currentOwnerIds.add(owner.id);
      if (file === "groups" && (owner as GroupRecord).dm === true) continue;
      const rawTasks = (owner as { tasks?: readonly unknown[] | null }).tasks ?? [];
      const taskIds: (string | undefined)[] = [];
      const taskTexts: string[] = [];
      for (const item of rawTasks) {
        const persisted = persistence.task(item as never);
        taskTexts.push(JSON.stringify(persisted));
        const tid = item && typeof item === "object" && typeof (item as { threadId?: unknown }).threadId === "string"
          ? (item as { threadId: string }).threadId
          : undefined;
        taskIds.push(tid);
      }
      const text: OwnerText = { id: owner.id, head: "", tail: "", split: false, tasks: taskTexts, ids: taskIds, objects: undefined };
      const key = this.ownerKey(kind, owner.id);
      const prev = this.held.get(key);
      const seqs = plan(kind, owner.id, prev, text, ops as never, counts);
      nextHeld.set(key, { ids: [...(text.ids ?? [])], texts: [...(text.tasks ?? [])], seqs });
      if (prev) {
        const prevById = new Map<string, string>();
        for (let i = 0; i < prev.ids.length; i++) if (prev.ids[i]) prevById.set(prev.ids[i]!, prev.texts[i]!);
        for (let i = 0; i < (text.ids?.length ?? 0); i++) {
          const tid = text.ids![i];
          const ttext = text.tasks![i];
          if (tid && ttext && hasPermissionChange(prevById.get(tid), ttext)) permissionChanged = true;
        }
      } else if ((text.tasks?.length ?? 0) > 0) {
        permissionChanged = true;
      }
    }

    // Deleted owners (explicit via deleteOwner or vanished from list).
    const deletedOwners = this.pendingDeletedOwners.filter((o) => o.kind === kind).map((o) => o.id);
    for (const key of this.held.keys()) {
      if (!key.startsWith(`${kind}:`)) continue;
      const id = key.slice(kind.length + 1);
      if (!currentOwnerIds.has(id) && !deletedOwners.includes(id)) deletedOwners.push(id);
    }

    // Check if the stripped JSON record text changed (ignoring generation number).
    const nextGen = this.generation + 1;
    const prevFileText = this.lastFileText[file] ?? (existsSync(this.filePath(file)) ? readFileSync(this.filePath(file), "utf8") : null);
    const currentGenText = file === "bots"
      ? serializeStrippedBots(owners as readonly BotRecord[], this.generation)
      : serializeStrippedGroups(owners as readonly GroupRecord[], this.generation);
    const recordChanged = prevFileText === null || currentGenText !== prevFileText || deletedOwners.length > 0 || this.pendingRecordWrite.has(file);
    this.pendingRecordWrite.delete(file);

    const explicitDeletedThreads = this.pendingDeletedThreads
      .filter((d) => d.kind === kind)
      .flatMap((d) => d.threadIds);

    if (ops.length === 0 && deletedOwners.length === 0 && explicitDeletedThreads.length === 0 && !recordChanged) {
      return;
    }

    if (recordChanged && recordChangedPermission(prevFileText, currentGenText)) {
      permissionChanged = true;
    }

    const nextFileText = recordChanged
      ? (file === "bots" ? serializeStrippedBots(owners as readonly BotRecord[], nextGen) : serializeStrippedGroups(owners as readonly GroupRecord[], nextGen))
      : null;
    const pendingHash = nextFileText !== null ? hashFileText(nextFileText) : null;

    // Build undo deltas before mutating SQLite.
    const rowDeltas: UndoRowDelta[] = [];
    const tombDeltas: UndoTombstoneDelta[] = [];
    const selectRow = db.prepare("SELECT owner_kind, owner_id, seq, record FROM threads WHERE thread_id = ?");
    const selectOwnerRows = db.prepare("SELECT thread_id, owner_kind, owner_id, seq, record FROM threads WHERE owner_kind = ? AND owner_id = ?");
    const selectTomb = db.prepare("SELECT at FROM tombstones WHERE kind = ? AND id = ?");
    const seenDeltaIds = new Set<string>();

    const captureRow = (id: string, rowKind: OwnerKind, rowOwner: string) => {
      if (seenDeltaIds.has(id)) return;
      seenDeltaIds.add(id);
      const cur = selectRow.get(id) as { owner_kind: OwnerKind; owner_id: string; seq: number; record: string } | undefined;
      rowDeltas.push({
        id,
        kind: cur?.owner_kind ?? rowKind,
        owner: cur?.owner_id ?? rowOwner,
        prev: cur ? { seq: cur.seq, record: cur.record } : null,
      });
    };

    const captureTomb = (tKind: "bot" | "group" | "thread", id: string) => {
      const cur = selectTomb.get(tKind, id) as { at: number } | undefined;
      tombDeltas.push({ kind: tKind, id, prevAt: cur ? cur.at : null });
    };

    if (recordChanged) {
      for (const op of ops) {
        if (op.id && op.kind && op.owner) captureRow(op.id, op.kind, op.owner);
      }
      for (const ownerId of deletedOwners) {
        const rows = selectOwnerRows.all(kind, ownerId) as { thread_id: string; owner_kind: OwnerKind; owner_id: string; seq: number; record: string }[];
        for (const r of rows) {
          if (!seenDeltaIds.has(r.thread_id)) {
            seenDeltaIds.add(r.thread_id);
            rowDeltas.push({ id: r.thread_id, kind: r.owner_kind, owner: r.owner_id, prev: { seq: r.seq, record: r.record } });
          }
        }
        captureTomb(kind, ownerId);
      }
      for (const ownerId of currentOwnerIds) {
        const cur = selectTomb.get(kind, ownerId) as { at: number } | undefined;
        if (cur) tombDeltas.push({ kind, id: ownerId, prevAt: cur.at });
      }
      for (const tid of explicitDeletedThreads) captureTomb("thread", tid);
    }

    const now = Date.now();
    const undo: UndoRecord | null = recordChanged && pendingHash !== null
      ? {
          files: [{ file, pendingHash, previousText: prevFileText }],
          rows: rowDeltas,
          tombstones: tombDeltas,
          prevGeneration: this.generation,
        }
      : null;

    // Step 1: One FULL commit.
    if (flippedFaults.failCommit) {
      flippedFaults.failCommit = false;
      throw new Error("injected flipped commit failure");
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id, seq = excluded.seq, record = excluded.record");
      const updateSeq = db.prepare("UPDATE threads SET seq = ? WHERE thread_id = ?");
      const delRow = db.prepare("DELETE FROM threads WHERE thread_id = ?");
      const delOwnerRows = db.prepare("DELETE FROM threads WHERE owner_kind = ? AND owner_id = ?");
      const insTomb = db.prepare("INSERT INTO tombstones(kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = excluded.at");
      const delTomb = db.prepare("DELETE FROM tombstones WHERE kind = ? AND id = ?");

      for (const op of ops) {
        if (op.op === "upsert") upsert.run(op.id!, op.kind!, op.owner!, op.seq!, op.record!);
        else if (op.op === "seq") updateSeq.run(op.seq!, op.id!);
        else if (op.op === "delete") {
          delRow.run(op.id!);
          insTomb.run("thread", op.id!, now);
        }
      }
      for (const tid of explicitDeletedThreads) {
        delRow.run(tid);
        insTomb.run("thread", tid, now);
      }
      for (const ownerId of deletedOwners) {
        delOwnerRows.run(kind, ownerId);
        insTomb.run(kind, ownerId, now);
      }
      for (const ownerId of currentOwnerIds) {
        delTomb.run(kind, ownerId);
      }

      setMeta(db, "generation", String(nextGen));
      if (undo && pendingHash !== null) {
        const hist = readHistoryEntries(db, file);
        hist.push({ hash: pendingHash, state: "pending" });
        writeHistoryEntries(db, file, hist);
        setMeta(db, "undo", JSON.stringify(undo));
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }

    this.generation = nextGen;
    this.commits++;
    writeGenerationFile(this.dataDir, { databaseId: this.databaseId, generation: nextGen }, permissionChanged);

    // Row-only commit finishes here — JSON file untouched.
    if (!recordChanged || nextFileText === null || !undo || pendingHash === null) {
      this.applyHeldUpdate(kind, nextHeld, deletedOwners);
      return;
    }

    // Step 2: Atomic JSON rename + folder sync.
    try {
      flippedFaults.beforeRename?.(file);
      if (flippedFaults.failRename || flippedFaults.failRenameFile === file) {
        flippedFaults.failRename = false;
        if (flippedFaults.failRenameFile === file) flippedFaults.failRenameFile = null;
        throw new Error(`injected ${file}.json rename failure`);
      }
      this.ownedFile(file).write(nextFileText);
      syncDir(this.dataDir);
    } catch (renameError) {
      this.jsonWriteFailures++;
      // Step 4: Compensating FULL commit applying undo.
      try {
        if (flippedFaults.failCompensate) {
          flippedFaults.failCompensate = false;
          throw new Error("injected compensating commit failure");
        }
        this.applyUndoCommit(db, undo);
      } catch (compError) {
        console.error(`[registry-flipped] compensating commit failed after ${file}.json write error; undo remains committed: ${compError instanceof Error ? compError.message : String(compError)}`);
      }
      throw renameError;
    }

    this.lastFileText[file] = nextFileText;
    this.applyHeldUpdate(kind, nextHeld, deletedOwners);

    // Step 3: Promote pending entry to accepted and delete undo.
    flippedFaults.afterRenameBeforeAccept?.(file);
    try {
      if (flippedFaults.failAccept) {
        flippedFaults.failAccept = false;
        throw new Error("injected accept commit failure");
      }
      db.exec("BEGIN IMMEDIATE");
      const hist = readHistoryEntries(db, file).map((h) =>
        h.hash === pendingHash ? { ...h, state: "accepted" as const } : h,
      );
      writeHistoryEntries(db, file, hist);
      deleteMeta(db, "undo");
      db.exec("COMMIT");
    } catch (acceptError) {
      // Undo stays committed; resolveOutstandingUndo handles it on next commit or restart.
      try { db.exec("ROLLBACK"); } catch {}
      console.error(`[registry-flipped] failed to promote pending history entry for ${file}.json; undo remains committed: ${acceptError instanceof Error ? acceptError.message : String(acceptError)}`);
    }
  }

  private applyHeldUpdate(kind: OwnerKind, nextHeld: Map<string, HeldOwner>, deletedOwners: readonly string[]): void {
    for (const [k, v] of nextHeld) this.held.set(k, v);
    for (const id of deletedOwners) this.held.delete(this.ownerKey(kind, id));
  }

  health(): FlippedHealthCounts {
    const rows = this.db
      ? Number((this.db.prepare("SELECT COUNT(*) AS n FROM threads WHERE deleted_at IS NULL").get() as { n: number }).n)
      : 0;
    return {
      layout: this.layout,
      generation: this.generation,
      rows,
      commits: this.commits,
      jsonWriteFailures: this.jsonWriteFailures,
      unacceptedFiles: this.unacceptedFiles,
      orphanOwners: this.orphanOwners,
      transcriptsWithoutRows: this.transcriptsWithoutRows,
    };
  }

  close(): void {
    if (!this.db) return;
    try { this.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
    try { this.db.close(); } catch {}
    this.db = null;
  }
}
