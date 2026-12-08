// Stage (c2) reader/writer for a flipped registry folder (docs/design/threads-in-sqlite.md, section 4 (c2)).
// Kept as its own class separate from stage (b)'s RowRegistry: rows commit synchronously with synchronous=FULL inside
// the save, and failures throw so commitRegistryChange rolls back memory. No deferred flush, no discard/reset path.

import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry } from "./atomic.ts";
import { foldIdentity, scanFileTexts, type Sliced } from "./bots-text.ts";



import type { OwnerKind, RowFile } from "./registry-rows.ts";


import type { BotRecord, GroupRecord } from "./store.ts";

export const REGISTRY_GENERATION_FILE = "registry.generation";
export const REGISTRY_STOP_FILE = "registry-stop.json";
export const REGISTRY_STOP_EXIT_CODE = 78;

export const FLIPPED_PRAGMAS = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA fullfsync = ON;
  PRAGMA checkpoint_fullfsync = ON;
  PRAGMA journal_size_limit = 16777216;
  PRAGMA wal_autocheckpoint = 0;
`;

export const FLIPPED_SCHEMA = `
  CREATE TABLE IF NOT EXISTS threads (
    thread_id   TEXT PRIMARY KEY,
    owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('bot', 'group')),
    owner_id    TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    record      TEXT NOT NULL CHECK (json_valid(record)),
    routine_run_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.routineRunId')) VIRTUAL,
    order_at     GENERATED ALWAYS AS (coalesce(json_extract(record, '$.lastThreadOrderAt'), json_extract(record, '$.createdAt'), 0)) VIRTUAL,
    archived_at  GENERATED ALWAYS AS (json_extract(record, '$.archivedAt')) VIRTUAL,
    closed_at    GENERATED ALWAYS AS (coalesce(json_extract(record, '$.closedAt'), json_extract(record, '$.closedBy.at'))) VIRTUAL,
    deleted_at   GENERATED ALWAYS AS (json_extract(record, '$.deletedAt')) VIRTUAL,
    pinned       GENERATED ALWAYS AS (json_extract(record, '$.pinned') IS 1) VIRTUAL,
    opened_by    GENERATED ALWAYS AS (json_extract(record, '$.openedBy.threadId')) VIRTUAL,
    creation_key GENERATED ALWAYS AS (json_extract(record, '$.creationKey')) VIRTUAL
  );
  CREATE INDEX IF NOT EXISTS threads_owner ON threads(owner_kind, owner_id, seq);
  CREATE INDEX IF NOT EXISTS threads_routine_run ON threads(routine_run_id) WHERE routine_run_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS threads_list ON threads(owner_kind, owner_id, order_at DESC, seq)
    WHERE deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL;
  CREATE INDEX IF NOT EXISTS threads_opened_by ON threads(opened_by) WHERE opened_by IS NOT NULL;
  CREATE INDEX IF NOT EXISTS threads_creation_key ON threads(owner_kind, owner_id, creation_key) WHERE creation_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tombstones (
    kind TEXT NOT NULL CHECK (kind IN ('bot', 'group', 'thread', 'orphan')),
    id   TEXT NOT NULL,
    at   INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
`;

export const HISTORY_LIMIT = 8;
const PERMISSION_KEYS = new Set(["approvalMode", "autoApprove", "alwaysAllow"]);
export const FLIPPED_MAX_VERSION = 3;

export type RegistryRecoveryChoiceId = "restore-copy" | "before-rows" | "take-inline" | "keep-rows";

export interface RegistryRecoveryChoice {
  id: RegistryRecoveryChoiceId;
  label: string;
  description: string;
  recommended?: boolean;
}

export type RegistryStopReason =
  | "db_missing_or_damaged"
  | "db_unknown_version"
  | "db_unexpected_layout"
  | "evidence_missing_active_thread"
  | "evidence_newer_record"
  | "evidence_newer_generation"
  | "undo_resolution_failed";

/** Thrown by FlippedRegistry when a flipped folder cannot safely load; Store re-throws this instead of returning []. */
export class RegistryLoadError extends Error {
  override name = "RegistryLoadError";
  readonly reason: RegistryStopReason;
  readonly choices: readonly RegistryRecoveryChoice[];
  readonly gap?: number;

  constructor(reason: RegistryStopReason, message: string, choices: readonly RegistryRecoveryChoice[], gap?: number) {
    super(message);
    this.reason = reason;
    this.choices = choices;
    this.gap = gap;
  }
}

export interface HistoryEntry {
  hash: string;
  state: "pending" | "accepted";
}

export interface UndoRowDelta {
  id: string;
  kind: OwnerKind;
  owner: string;
  /** Previous row state, or null when the commit inserted this row. */
  prev: { seq: number; record: string } | null;
}

export interface UndoTombstoneDelta {
  kind: "bot" | "group" | "thread";
  id: string;
  /** Previous `at` timestamp, or null when the commit inserted this tombstone. */
  prevAt: number | null;
}

export interface UndoFileEntry {
  file: RowFile;
  pendingHash: string;
  previousText: string | null;
}

export interface UndoRecord {
  files: UndoFileEntry[];
  rows: UndoRowDelta[];
  tombstones: UndoTombstoneDelta[];
  prevGeneration: number;
}

export interface GenerationFile {
  databaseId: string;
  generation: number;
}

export interface FlippedHealthCounts {
  layout: "rows" | "flipping";
  generation: number;
  rows: number;
  commits: number;
  jsonWriteFailures: number;
  unacceptedFiles: number;
  orphanOwners: number;
  transcriptsWithoutRows: number;
}

/** Test seam for injecting failures at each step of a flipped save. */
export const flippedFaults = {
  failCommit: false,
  failRename: false,
  failRenameFile: null as RowFile | null,
  failAccept: false,
  failCompensate: false,
  beforeRename: null as null | ((file: RowFile) => void),
  afterRenameBeforeAccept: null as null | ((file: RowFile) => void),
};

export interface HeldOwner {
  ids: (string | undefined)[];
  texts: string[];
  seqs: (number | undefined)[];
}

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM registry_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function getMetaJson<T>(db: DatabaseSync, key: string): T | null {
  const raw = getMeta(db, key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO registry_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function deleteMeta(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM registry_meta WHERE key = ?").run(key);
}

export function readGenerationFile(dataDir: string): GenerationFile | null {
  const file = join(dataDir, REGISTRY_GENERATION_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<GenerationFile> | null;
    if (raw && typeof raw.databaseId === "string" && typeof raw.generation === "number" && Number.isFinite(raw.generation)) {
      return { databaseId: raw.databaseId, generation: raw.generation };
    }
  } catch {
  }
  return null;
}

export function writeGenerationFile(dataDir: string, info: GenerationFile, sync: boolean): void {
  const file = join(dataDir, REGISTRY_GENERATION_FILE);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = `${JSON.stringify(info)}\n`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text, 0, "utf8");
    if (sync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameWithRetry(tmp, file);
  if (sync && process.platform !== "win32") {
    try {
      const dirFd = openSync(dirname(file), "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch {
    }
  }
}

export function readHistoryEntries(db: DatabaseSync, file: RowFile): HistoryEntry[] {
  const raw = getMetaJson<unknown>(db, `history.${file}`);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is HistoryEntry =>
    Boolean(item) && typeof item === "object" && typeof (item as HistoryEntry).hash === "string"
    && ((item as HistoryEntry).state === "pending" || (item as HistoryEntry).state === "accepted"),
  );
}

export function writeHistoryEntries(db: DatabaseSync, file: RowFile, entries: HistoryEntry[]): void {
  setMeta(db, `history.${file}`, JSON.stringify(entries.slice(-HISTORY_LIMIT)));
}

export function copyUnacceptedFile(filePath: string, now: () => number = Date.now): string | null {
  if (!existsSync(filePath)) return null;
  const stamp = Math.floor(now());
  let dest = `${filePath}.unaccepted-${stamp}`;
  for (let i = 1; existsSync(dest); i++) dest = `${filePath}.unaccepted-${stamp}-${i}`;
  try {
    copyFileSync(filePath, dest);
    try { chmodSync(dest, 0o600); } catch {}
    return dest;
  } catch {
    return null;
  }
}

export function drainSliced<T>(gen: Sliced<T>): T {
  for (;;) {
    const step = gen.next();
    if (step.done) return step.value;
  }
}

export function hashFileText(text: string): string {
  const owners = drainSliced(scanFileTexts(text));
  return foldIdentity(owners);
}

export function recordGeneration(record: Record<string, unknown>): number | null {
  const ti = record.threadsIn;
  if (ti && typeof ti === "object" && typeof (ti as { generation?: unknown }).generation === "number") {
    return (ti as { generation: number }).generation;
  }
  return null;
}

export function stripThreadsIn<T extends Record<string, unknown>>(record: T): T {
  if (!("threadsIn" in record)) return record;
  const { threadsIn: _ti, ...rest } = record;
  return rest as T;
}

export function serializeStrippedBots(bots: readonly BotRecord[], generation: number): string {
  const records = bots.map((bot) => {
    const { busy: _busy, activity: _activity, tasks: _tasks, ...rest } = bot;
    return { ...rest, threadsIn: { generation } };
  });
  return `${JSON.stringify(records, null, 2)}\n`;
}

export function serializeStrippedGroups(groups: readonly GroupRecord[], generation: number): string {
  const records = groups.map((group) => {
    const { busyBotId: _busy, turnStartedAt: _started, tasks: _tasks, ...rest } = group;
    return group.dm === true ? rest : { ...rest, threadsIn: { generation } };
  });
  return `${JSON.stringify(records, null, 2)}\n`;
}

export function hasPermissionChange(prevText: string | undefined, nextText: string): boolean {
  if (prevText === nextText) return false;
  try {
    const prev = prevText ? (JSON.parse(prevText) as Record<string, unknown>) : {};
    const next = JSON.parse(nextText) as Record<string, unknown>;
    for (const key of PERMISSION_KEYS) {
      if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) return true;
    }
  } catch {
    return true;
  }
  return false;
}

export function recordChangedPermission(prevRecordText: string | null, nextRecordText: string): boolean {
  if (prevRecordText === nextRecordText) return false;
  try {
    const prevList = prevRecordText ? (JSON.parse(prevRecordText) as Record<string, unknown>[]) : [];
    const nextList = JSON.parse(nextRecordText) as Record<string, unknown>[];
    if (prevList.length !== nextList.length) return true;
    const prevById = new Map(prevList.map((r) => [String(r.id ?? ""), r]));
    for (const rec of nextList) {
      const old = prevById.get(String(rec.id ?? ""));
      if (!old) return true;
      for (const key of PERMISSION_KEYS) {
        if (JSON.stringify(old[key]) !== JSON.stringify(rec[key])) return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

export function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
  }
}

export function countTranscriptsWithoutRows(dataDir: string, db: DatabaseSync): number {
  const messagesPath = join(dataDir, "messages.db");
  if (!existsSync(messagesPath)) return 0;
  let mdb: DatabaseSync | null = null;
  try {
    mdb = new DatabaseSync(messagesPath, { readOnly: true, timeout: 1000 });
    const hasTable = mdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
    if (!hasTable) return 0;
    const msgThreads = mdb.prepare("SELECT DISTINCT thread_id FROM messages").all() as { thread_id: string }[];
    if (msgThreads.length === 0) return 0;
    const knownRows = new Set(
      (db.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[]).map((r) => r.thread_id),
    );
    const tombstoned = new Set(
      (db.prepare("SELECT id FROM tombstones WHERE kind IN ('thread', 'orphan')").all() as { id: string }[]).map((r) => r.id),
    );
    let missing = 0;
    for (const { thread_id } of msgThreads) {
      if (!knownRows.has(thread_id) && !tombstoned.has(thread_id)) missing++;
    }
    return missing;
  } catch {
    return 0;
  } finally {
    try { mdb?.close(); } catch {}
  }
}
