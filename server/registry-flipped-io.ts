// The small parts of the flipped registry (docs/design/threads-in-sqlite.md, sections 2 and 4 (c2)): its pragmas, the
// meta rows it keeps (hash history, undo), the text of a record once its threads live in rows, and how a storage
// error is told apart from damage. registry-flipped.ts is the class that uses them.
import { closeSync, existsSync, fsyncSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { writeFileAtomic } from "./atomic.ts";
import { foldIdentity, scanFileTexts, type Sliced } from "./bots-text.ts";
import { damagedDatabase } from "./registry-db.ts";
import type { OwnerKind, RowFile } from "./registry-rows.ts";
import type { RegistryStopReason } from "./registry-stop.ts";

/** A wait for a lock blocks the whole server (the connection is synchronous), so it is short (section 2). */
export const FLIPPED_BUSY_TIMEOUT_MS = 250;

export const FLIPPED_PRAGMAS = `
  PRAGMA busy_timeout = ${FLIPPED_BUSY_TIMEOUT_MS};
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA fullfsync = ON;
  PRAGMA checkpoint_fullfsync = ON;
  PRAGMA journal_size_limit = 16777216;
  PRAGMA wal_autocheckpoint = 0;
`;

export const HISTORY_LIMIT = 8;
export const FLIPPED_VERSION = 3;
const PERMISSION_KEYS = ["approvalMode", "autoApprove", "alwaysAllow"] as const;
/** What a bot's record copies from its active thread; the load works them out again, so a flipped record leaves them
 * out and a thread change does not rewrite bots.json (section 3). */
const COPIED_BOT_FIELDS = ["resumeCursors", "rewound", "pinnedMessageId", "unread"] as const;

export interface HistoryEntry {
  hash: string;
  state: "pending" | "accepted";
}

export interface UndoRow {
  id: string;
  /** The row as it was before the commit, or null when the commit made it. */
  prev: { kind: OwnerKind; owner: string; seq: number; record: string } | null;
}

export interface UndoTombstone {
  kind: OwnerKind;
  id: string;
  /** When the owner was tombstoned before the commit, or null when it was not. */
  prevAt: number | null;
}

export interface UndoFile {
  file: RowFile;
  pendingHash: string;
  /** The file's text before the save; null when the file did not exist. */
  previousText: string | null;
}

/** What puts back a save whose rename did not happen (section 4 (c2), "the undo record"). */
export interface UndoRecord {
  files: UndoFile[];
  rows: UndoRow[];
  tombstones: UndoTombstone[];
}

export interface FlippedHealthCounts {
  layout: "rows" | "flipping";
  generation: number;
  rows: number;
  commits: number;
  checkpoints: number;
  /** Thread changes a whole pass found that no save had named. */
  repaired: number;
  jsonWriteFailures: number;
  generationWriteFailures: number;
  unacceptedFiles: number;
  orphanOwners: number;
  transcriptsWithoutRows: number;
}

/** Test seam: a failure, or a hook (a crash test ends the process there), at each step of a flipped save. */
export const flippedFaults = {
  /** The next commit throws before anything is written, carrying this SQLite code (13: full; 5: busy). */
  failCommit: null as null | number,
  failRename: null as null | RowFile | "any",
  failAccept: false,
  failCompensate: false,
  afterCommit: null as null | (() => void),
  afterRename: null as null | ((file: RowFile) => void),
};

export function sqliteFault(errcode: number): Error {
  const errstr = errcode === 5 ? "database is locked" : errcode === 8 ? "attempt to write a readonly database" : "database or disk is full";
  return Object.assign(new Error(errstr), { code: "ERR_SQLITE_ERROR", errcode, errstr });
}

/** What the rows hold of one owner, and its record's text as last written (without `threadsIn`). */
export interface HeldOwner {
  ids: (string | undefined)[];
  texts: string[];
  seqs: (number | undefined)[];
  record: string;
  /** A direct-message room: no threads, and no `threadsIn` on its record. */
  threadless: boolean;
  /** For a bot: the safety fields of its record and of each thread (bot-safety-digest.ts) when they were last written,
   * so a permission changed in place is written by the next save even when no save named it. */
  safety?: { owner: string; threads: (string | undefined)[] };
}

const metaGet = "SELECT value FROM registry_meta WHERE key = ?";

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare(metaGet).get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function getMetaJson<T>(db: DatabaseSync, key: string): T | null {
  const raw = getMeta(db, key);
  if (raw === null) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

/** A meta value that may be a plain string or a JSON-encoded one ("rows" or "\"rows\""). */
export function getMetaWord(db: DatabaseSync, key: string): string | null {
  const raw = getMeta(db, key);
  if (raw === null) return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    return typeof decoded === "string" || typeof decoded === "number" ? String(decoded) : raw;
  } catch {
    return raw;
  }
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO registry_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function deleteMeta(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM registry_meta WHERE key = ?").run(key);
}

export function readHistory(db: DatabaseSync, file: RowFile): HistoryEntry[] {
  const raw = getMetaJson<unknown>(db, `history.${file}`);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is HistoryEntry =>
    Boolean(item) && typeof item === "object" && typeof (item as HistoryEntry).hash === "string"
    && ((item as HistoryEntry).state === "pending" || (item as HistoryEntry).state === "accepted"));
}

export function writeHistory(db: DatabaseSync, file: RowFile, entries: readonly HistoryEntry[]): void {
  setMeta(db, `history.${file}`, JSON.stringify(entries.slice(-HISTORY_LIMIT)));
}

/** Marks `hash` accepted in the file's history, adding it when it is not there. */
export function acceptHash(db: DatabaseSync, file: RowFile, hash: string): void {
  const entries = readHistory(db, file);
  const at = entries.findIndex((entry) => entry.hash === hash);
  if (at >= 0) entries[at] = { hash, state: "accepted" };
  else entries.push({ hash, state: "accepted" });
  writeHistory(db, file, entries);
}

export function drainSliced<T>(work: Sliced<T>): T {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

/** The folded hash of a registry file's text (bots-text.ts), as the history keeps it. */
export const hashFileText = (text: string): string => foldIdentity(drainSliced(scanFileTexts(text)));

/** The generation a record was written after, when it carries a well-formed `threadsIn`. */
export function recordGeneration(record: Record<string, unknown>): number | null {
  const threadsIn = record.threadsIn as { generation?: unknown } | null | undefined;
  return threadsIn && typeof threadsIn === "object" && typeof threadsIn.generation === "number" && Number.isFinite(threadsIn.generation) ? threadsIn.generation : null;
}

/** A record's text once its threads live in rows: no `tasks`, no `threadsIn`, and for a bot none of the fields copied
 * from its active thread. `record` is the owner as its file would store it. */
export function flippedRecordText(file: RowFile, record: object): string {
  const { tasks: _tasks, threadsIn: _threadsIn, ...rest } = record as Record<string, unknown>;
  if (file === "bots") for (const key of COPIED_BOT_FIELDS) delete rest[key];
  return JSON.stringify(rest);
}

/** The file's text: each record with the generation it is written after (a direct-message room carries none). */
export function recordsFileText(records: readonly { record: string; threadless: boolean }[], generation: number): string {
  const mark = `"threadsIn":{"generation":${generation}}}`;
  return `[${records.map(({ record, threadless }) => threadless ? record : record === "{}" ? `{${mark}` : `${record.slice(0, -1)},${mark}`).join(",")}]\n`;
}

/** Renames a registry file's new text into place (owner-only) and syncs its folder, so the rename survives a power
 * cut where the system has a folder sync (Windows has none; the hash history covers it). */
export function writeRecordsFile(path: string, text: string): void {
  writeFileAtomic(path, text, { mode: 0o600 });
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dirname(path), "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {}
}

/** No permission field at all, as JSON.stringify writes three absent values. */
const NO_PERMISSIONS = JSON.stringify(PERMISSION_KEYS.map(() => undefined));
const permissionsOf = (text: string | undefined): string => {
  if (!text) return NO_PERMISSIONS;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(PERMISSION_KEYS.map((key) => value[key]));
  } catch {
    return text;
  }
};

/** Whether a thread's or a record's permission fields differ between two of its texts. A new thread or record (`prev`
 * undefined) counts only when it carries a permission field: one without any changes no permission. */
export const permissionChanged = (prev: string | undefined, next: string | undefined): boolean => prev !== next && permissionsOf(prev) !== permissionsOf(next);

export type StorageProblem = Extract<RegistryStopReason, "busy" | "read_only" | "no_space" | "db_damaged" | "unexpected">;

/** Tells damage (positive proof: SQLite says the file is not a database, or is malformed) from what passes: a lock,
 * a folder that cannot be written, a full disk. Anything else is unexpected, and is never treated as damage. */
export function storageProblem(error: unknown): StorageProblem {
  if (damagedDatabase(error)) return "db_damaged";
  const errcode = Number((error as { errcode?: unknown } | null)?.errcode);
  const primary = Number.isInteger(errcode) ? errcode & 0xff : -1;
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const text = error instanceof Error ? error.message : String(error);
  if (primary === 5 || primary === 6 || code === "EBUSY" || /database is locked|database table is locked/.test(text)) return "busy";
  if (primary === 8 || primary === 14 || ["EACCES", "EPERM", "EROFS"].includes(code) || /readonly database/.test(text)) return "read_only";
  if (primary === 13 || ["ENOSPC", "EDQUOT"].includes(code) || /database or disk is full/.test(text)) return "no_space";
  return "unexpected";
}

/** Threads in messages.db that have no row and are not in the orphan baseline: counted, never a stop (section 4 (c2)). */
export function countTranscriptsWithoutRows(dataDir: string, db: DatabaseSync): number {
  const messagesPath = join(dataDir, "messages.db");
  if (!existsSync(messagesPath)) return 0;
  let mdb: DatabaseSync | null = null;
  try {
    mdb = new DatabaseSync(messagesPath, { readOnly: true, timeout: 1000 });
    if (!mdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) return 0;
    const threads = mdb.prepare("SELECT DISTINCT thread_id FROM messages").all() as { thread_id: string }[];
    if (!threads.length) return 0;
    const known = new Set((db.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[]).map((row) => row.thread_id));
    const baseline = new Set((db.prepare("SELECT id FROM tombstones WHERE kind IN ('thread', 'orphan')").all() as { id: string }[]).map((row) => row.id));
    return threads.filter(({ thread_id }) => !known.has(thread_id) && !baseline.has(thread_id)).length;
  } catch {
    return 0;
  } finally {
    try { mdb?.close(); } catch {}
  }
}
