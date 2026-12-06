// registry.db: the threads of bots.json and groups.json as rows, one per thread (docs/design/threads-in-sqlite.md,
// section 2). Until a folder is flipped (stage d, not built) the JSON is the only truth and these rows are a checked copy
// written after it, so the file is disposable: a damaged one is deleted and built again from the JSON, and one a later
// release wrote (a higher user_version) is left alone, with rows off for this run.
// Automatic checkpoints are off, so no save pays for one: the row writer runs a PASSIVE checkpoint on an idle timer, when
// the log is over 1 MB or has reached 16 MB, and at close.
import { chmodSync, closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const REGISTRY_DB = "registry.db";
/** The database, its log and its shared memory: what a backup leaves out and a reset removes. */
export const REGISTRY_DB_FILES = [REGISTRY_DB, `${REGISTRY_DB}-wal`, `${REGISTRY_DB}-shm`, `${REGISTRY_DB}-journal`] as const;
export const REGISTRY_DB_VERSION = 1;

// busy_timeout is 100 ms while the rows are disposable (stage b): a commit that waits longer for another process's lock
// fails, the rows are marked stale, and the next flush catches up; a save never waits seconds on a copy.
const PRAGMAS = `
  PRAGMA busy_timeout = 100;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA fullfsync = ON;
  PRAGMA checkpoint_fullfsync = ON;
  PRAGMA journal_size_limit = 16777216;
  PRAGMA wal_autocheckpoint = 0;
`;

// Version 1 of the schema (section 2). `tombstones`, and the registry_meta keys of the flipped layout, are made now and
// used from stage (c): a later user_version only adds to this.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS threads (
    thread_id   TEXT PRIMARY KEY,
    owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('bot', 'group')),
    owner_id    TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    record      TEXT NOT NULL CHECK (json_valid(record)),
    routine_run_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.routineRunId')) VIRTUAL
  );
  CREATE INDEX IF NOT EXISTS threads_owner ON threads(owner_kind, owner_id, seq);
  CREATE INDEX IF NOT EXISTS threads_routine_run ON threads(routine_run_id) WHERE routine_run_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tombstones (
    kind TEXT NOT NULL CHECK (kind IN ('bot', 'group', 'thread', 'orphan')),
    id   TEXT NOT NULL,
    at   INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
`;

/** registry.db was written by a later release: left alone, and rows stay off for this run. */
export class RegistryDbVersionError extends Error {
  readonly version: number;
  constructor(version: number) {
    super(`registry.db has schema version ${version}, newer than this release's ${REGISTRY_DB_VERSION}; thread rows stay off and the file is left alone`);
    this.version = version;
  }
}

export const registryDbPath = (dataDir: string): string => join(dataDir, REGISTRY_DB);

/** Opens registry.db, creating it (owner-only) and its schema when new. Throws RegistryDbVersionError for a later
 * schema, and SQLite's own error for a file that is not a database or is damaged. */
export function openRegistryDb(dataDir: string): DatabaseSync {
  const file = registryDbPath(dataDir);
  // The threads are as private as bots.json: owner-only, also repairing an existing file's permissive umask.
  closeSync(openSync(file, "a", 0o600));
  try { chmodSync(file, 0o600); } catch {}
  const db = new DatabaseSync(file);
  try {
    db.exec(PRAGMAS);
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > REGISTRY_DB_VERSION) throw new RegistryDbVersionError(version);
    if (version < REGISTRY_DB_VERSION) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${REGISTRY_DB_VERSION}`);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    }
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

/** SQLite's own quick check: "ok", or the first problem it found. */
export function quickCheck(db: DatabaseSync): string {
  const row = db.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
  return String(row ? Object.values(row)[0] : "no answer");
}

/** Removes registry.db and its sidecars (closed first: Windows refuses to delete an open file). */
export function removeRegistryDb(dataDir: string): void {
  for (const name of REGISTRY_DB_FILES) rmSync(join(dataDir, name), { force: true });
}

/** Whether `error` says the file itself is unusable (not a database, damaged), rather than busy, full or failing:
 * SQLite's primary codes SQLITE_CORRUPT (11) and SQLITE_NOTADB (26). */
export function damagedDatabase(error: unknown): boolean {
  const code = Number((error as { errcode?: unknown } | null)?.errcode);
  if (Number.isInteger(code)) return [11, 26].includes(code & 0xff);
  return /file is not a database|database disk image is malformed/.test(error instanceof Error ? error.message : String(error));
}

/** SQLite's code name for `error`, or its message: for one log line. */
export function sqliteReason(error: unknown): string {
  const errstr = (error as { errstr?: unknown } | null)?.errstr;
  const code = (error as { code?: unknown } | null)?.code;
  return [typeof code === "string" ? code : "", typeof errstr === "string" ? errstr : error instanceof Error ? error.message : String(error)].filter(Boolean).join(": ");
}
