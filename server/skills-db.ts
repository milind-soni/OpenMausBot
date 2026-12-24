// skills.db (stage a seam): normalized, versioned SQLite shadow schema written beside the three existing JSON skill
// stores (per-bot manifests, skills-library, workspace-skills). Follows docs/design/threads-in-sqlite.md and
// server/registry-db.ts: until a future two-release DATA_FORMAT flip lands, the JSON stores remain the sole source of
// truth, skills.db is disposable and opt-in (off by default), and a newer user_version is always left untouched.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry } from "./atomic.ts";

export const SKILLS_DB = "skills.db";
/** The database file and its SQLite sidecars. */
export const SKILLS_DB_FILES = [SKILLS_DB, `${SKILLS_DB}-wal`, `${SKILLS_DB}-shm`, `${SKILLS_DB}-journal`] as const;
const SKILLS_DB_SIDECARS = [`${SKILLS_DB}-wal`, `${SKILLS_DB}-shm`, `${SKILLS_DB}-journal`] as const;

/** Schema version ladder: 1 = stage (a)/(b) disposable shadow copy; higher versions belong to newer/flipped releases. */
export const SKILLS_DB_VERSION = 1;

export type SkillDbOriginKind = "private" | "library" | "workspace";

export type SkillDbReviewState =
  | "approved"
  | "disabled"
  | "private-enabled"
  | "private-disabled"
  | "workspace-enabled"
  | "workspace-disabled"
  | "tampered";

export type SkillDbTargetKind = "all_bots" | "department" | "bot" | "device";

export type SkillDbAssignmentSource =
  | "private_owner"
  | "explicit"
  | "every_bot"
  | "department"
  | "chief_on"
  | "chief_off"
  | "opt_out"
  | "workspace_scope"
  | "workspace_bot_off";

// Matches server/registry-db.ts: 100 ms busy_timeout so disposable shadow writes never stall a live request,
// WAL + synchronous=NORMAL + manual checkpoints (wal_autocheckpoint = 0).
const PRAGMAS = `
  PRAGMA busy_timeout = 100;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA fullfsync = ON;
  PRAGMA checkpoint_fullfsync = ON;
  PRAGMA journal_size_limit = 16777216;
  PRAGMA wal_autocheckpoint = 0;
  PRAGMA foreign_keys = ON;
`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS skills (
    skill_id            TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    origin_kind         TEXT NOT NULL CHECK (origin_kind IN ('private', 'library', 'workspace')),
    owner_bot_id        TEXT NOT NULL DEFAULT '',
    current_revision_id TEXT NOT NULL,
    source              TEXT NOT NULL,
    source_kind         TEXT NOT NULL,
    enabled             INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    every_bot           INTEGER NOT NULL DEFAULT 0 CHECK (every_bot IN (0, 1)),
    scope_json          TEXT NOT NULL CHECK (json_valid(scope_json)),
    bot_off_json        TEXT NOT NULL CHECK (json_valid(bot_off_json)),
    warnings_json       TEXT NOT NULL CHECK (json_valid(warnings_json)),
    imported_at         TEXT NOT NULL,
    updated_at          INTEGER NOT NULL,
    UNIQUE (origin_kind, owner_bot_id, name)
  );
  CREATE INDEX IF NOT EXISTS skills_name_origin ON skills(name, origin_kind);
  CREATE INDEX IF NOT EXISTS skills_owner_bot ON skills(owner_bot_id) WHERE origin_kind = 'private';

  -- review_state is bound strictly to (origin_kind, skill_md_sha256, files_sha256) via revision_id,
  -- preventing a library or shared review approval from carrying over to a same-named private copy.
  CREATE TABLE IF NOT EXISTS skill_revisions (
    revision_id        TEXT PRIMARY KEY,
    skill_id           TEXT NOT NULL REFERENCES skills(skill_id) ON DELETE CASCADE,
    origin_kind        TEXT NOT NULL CHECK (origin_kind IN ('private', 'library', 'workspace')),
    skill_md_sha256    TEXT NOT NULL,
    files_sha256       TEXT,
    version            TEXT,
    description        TEXT NOT NULL,
    review_state       TEXT NOT NULL CHECK (review_state IN (
      'approved', 'disabled', 'private-enabled', 'private-disabled',
      'workspace-enabled', 'workspace-disabled', 'tampered'
    )),
    intact             INTEGER NOT NULL CHECK (intact IN (0, 1)),
    resolved_file_path TEXT NOT NULL,
    created_at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_revisions_skill ON skill_revisions(skill_id);
  CREATE INDEX IF NOT EXISTS skill_revisions_binding ON skill_revisions(origin_kind, skill_md_sha256, files_sha256);

  CREATE TABLE IF NOT EXISTS skill_revision_files (
    revision_id TEXT NOT NULL REFERENCES skill_revisions(revision_id) ON DELETE CASCADE,
    rel_path    TEXT NOT NULL,
    executable  INTEGER NOT NULL DEFAULT 0 CHECK (executable IN (0, 1)),
    PRIMARY KEY (revision_id, rel_path)
  );

  CREATE TABLE IF NOT EXISTS skill_assignments (
    skill_id          TEXT NOT NULL REFERENCES skills(skill_id) ON DELETE CASCADE,
    target_kind       TEXT NOT NULL CHECK (target_kind IN ('all_bots', 'department', 'bot', 'device')),
    target_id         TEXT NOT NULL,
    assignment_source TEXT NOT NULL CHECK (assignment_source IN (
      'private_owner', 'explicit', 'every_bot', 'department',
      'chief_on', 'chief_off', 'opt_out', 'workspace_scope', 'workspace_bot_off'
    )),
    source_department TEXT,
    enabled           INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revoked_at        INTEGER,
    PRIMARY KEY (skill_id, target_kind, target_id, assignment_source)
  );
  CREATE INDEX IF NOT EXISTS skill_assignments_target ON skill_assignments(target_kind, target_id, assignment_source);

  CREATE TABLE IF NOT EXISTS skill_events (
    event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    skill_id    TEXT NOT NULL,
    revision_id TEXT,
    actor       TEXT NOT NULL,
    action      TEXT NOT NULL,
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
    at          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_events_skill ON skill_events(skill_id, at DESC);

  CREATE TABLE IF NOT EXISTS skills_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** skills.db was written by a later release: leave it alone and keep shadow sync off for this run. */
export class SkillsDbVersionError extends Error {
  readonly version: number;
  constructor(version: number) {
    super(`skills.db has schema version ${version}, newer than this release's ${SKILLS_DB_VERSION}; shadow sync stays off and the file is left alone`);
    this.version = version;
  }
}

export const skillsDbPath = (dataDir: string): string => join(dataDir, SKILLS_DB);

/** Deterministic primary key keeping private, library, and shared copies distinct even when names match. */
export function makeSkillDbId(originKind: SkillDbOriginKind, name: string, ownerBotId = ""): string {
  return `${originKind}:${originKind === "private" ? ownerBotId : ""}:${name}`;
}

/** Deterministic revision id binding review_state strictly to (originKind, ownerBotId, skillMdSha256, filesSha256). */
export function makeSkillRevisionId(
  originKind: SkillDbOriginKind,
  skillMdSha256: string,
  filesSha256: string | null,
  ownerBotId = "",
): string {
  const scope = originKind === "private" ? ownerBotId : "";
  return createHash("sha256")
    .update(`${originKind}|${scope}|${skillMdSha256}|${filesSha256 ?? ""}`)
    .digest("hex");
}

/** Opens skills.db, creating it (owner-only 0600) and initializing version-1 DDL when new.
 * Throws SkillsDbVersionError for any user_version > SKILLS_DB_VERSION, leaving the database untouched. */
export function openSkillsDb(dataDir: string): DatabaseSync {
  const file = skillsDbPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    // Check user_version read-only before chmodSync or PRAGMA journal_mode = WAL so a newer release's
    // database (including one in DELETE mode) is never mutated before throwing SkillsDbVersionError.
    const probe = new DatabaseSync(file, { readOnly: true });
    let existingVersion: number;
    try {
      existingVersion = Number((probe.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    } finally {
      try { probe.close(); } catch {}
    }
    if (existingVersion > SKILLS_DB_VERSION) throw new SkillsDbVersionError(existingVersion);
  }
  closeSync(openSync(file, "a", 0o600));
  try { chmodSync(file, 0o600); } catch {}
  const db = new DatabaseSync(file);
  try {
    db.exec(PRAGMAS);
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > SKILLS_DB_VERSION) throw new SkillsDbVersionError(version);
    if (version < SKILLS_DB_VERSION) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SKILLS_DB_VERSION}`);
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

/** SQLite quick integrity check: "ok", or the first error message returned. */
export function quickCheckSkillsDb(db: DatabaseSync): string {
  const row = db.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
  return String(row ? Object.values(row)[0] : "no answer");
}

/** Removes skills.db and its sidecars (close all handles first on Windows). */
export function removeSkillsDb(dataDir: string): void {
  for (const name of SKILLS_DB_FILES) rmSync(join(dataDir, name), { force: true });
}

/** Moves a damaged skills.db aside to `skills.db.damaged-<timestamp>` and drops sidecars. */
export function moveDamagedSkillsDb(dataDir: string, now: () => number = Date.now): string | null {
  const file = skillsDbPath(dataDir);
  let moved: string | null = null;
  if (existsSync(file)) {
    const stamp = Math.floor(now());
    let dest = join(dataDir, `${SKILLS_DB}.damaged-${stamp}`);
    for (let i = 1; existsSync(dest); i++) dest = join(dataDir, `${SKILLS_DB}.damaged-${stamp}-${i}`);
    renameWithRetry(file, dest);
    moved = dest;
  }
  for (const name of SKILLS_DB_SIDECARS) rmSync(join(dataDir, name), { force: true });
  return moved;
}

/** Whether `error` indicates a corrupt or non-database SQLite file (SQLITE_CORRUPT=11 or SQLITE_NOTADB=26). */
export function damagedSkillsDb(error: unknown): boolean {
  const code = Number((error as { errcode?: unknown } | null)?.errcode);
  if (Number.isInteger(code)) return [11, 26].includes(code & 0xff);
  return /file is not a database|database disk image is malformed/.test(error instanceof Error ? error.message : String(error));
}

export function skillsDbReason(error: unknown): string {
  const errstr = (error as { errstr?: unknown } | null)?.errstr;
  const code = (error as { code?: unknown } | null)?.code;
  return [typeof code === "string" ? code : "", typeof errstr === "string" ? errstr : error instanceof Error ? error.message : String(error)].filter(Boolean).join(": ");
}
