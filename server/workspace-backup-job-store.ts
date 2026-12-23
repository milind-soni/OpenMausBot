import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WORKSPACE_BUSY_CODE, type WorkspaceBackupExportStatus, type WorkspaceBackupJobPhase,
  type WorkspaceBackupProgress, type WorkspaceBackupSummary, type WorkspaceBusyReason,
} from "../shared/workspace-backup.ts";
import { busyReasonsSeenBy } from "./workspace-busy.ts";
import { backupRoot, folder } from "./workspace-backup-common.ts";
import type { ScanCounters } from "./workspace-backup-scanner.ts";

export interface JobSees {
  bot: (id: string) => boolean;
  group: (id: string) => boolean;
}

const SEES_NONE: JobSees = { bot: () => false, group: () => false };

export const JOB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS job (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_at_iso TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  salt_hex TEXT NOT NULL,
  key_check TEXT NOT NULL,
  source_data_dir TEXT NOT NULL,
  app_version TEXT NOT NULL,
  client_state_json TEXT NOT NULL,
  privacy_json TEXT,
  counters_json TEXT NOT NULL,
  summary_json TEXT,
  strict_quiesce INTEGER NOT NULL DEFAULT 0,
  chunk_max_entries INTEGER NOT NULL,
  chunk_max_bytes INTEGER NOT NULL,
  total_archive_bytes INTEGER,
  header_hex TEXT,
  footer_hex TEXT,
  index_bytes INTEGER,
  etag TEXT,
  error TEXT,
  error_key TEXT,
  error_params_json TEXT,
  error_code TEXT,
  error_reasons_json TEXT,
  pause_reason TEXT
);
CREATE TABLE IF NOT EXISTS scan_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dir_path TEXT NOT NULL,
  fs_path TEXT NOT NULL,
  chain_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  path_lower TEXT NOT NULL UNIQUE,
  fs_path TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  mode INTEGER NOT NULL,
  chunk_index INTEGER,
  special_kind TEXT
);
CREATE INDEX IF NOT EXISTS idx_entries_chunk ON entries(chunk_index);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_index INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  entries_count INTEGER NOT NULL DEFAULT 0,
  files_count INTEGER NOT NULL DEFAULT 0,
  dirs_count INTEGER NOT NULL DEFAULT 0,
  plain_bytes INTEGER NOT NULL DEFAULT 0,
  cipher_bytes INTEGER NOT NULL DEFAULT 0,
  cipher_sha256 TEXT,
  file_name TEXT NOT NULL,
  committed_at INTEGER
);
`;

export interface JobStatusRow {
  id: string;
  request_id?: string;
  updated_at?: number;
  status: string;
  phase: WorkspaceBackupJobPhase;
  created_at_iso: string;
  expires_at: number;
  summary_json: string | null;
  error: string | null;
  error_key: string | null;
  error_params_json: string | null;
  error_code?: string | null;
  error_reasons_json?: string | null;
  pause_reason?: string | null;
}

export function jobsBaseDir(dataDir: string, create = false): string {
  const path = join(create ? backupRoot(dataDir) : join(resolve(dataDir), ".backups"), "jobs");
  if (create) folder(path);
  return path;
}

export function lockJobDbPermissions(jobDir: string): void {
  if (process.platform === "win32") return;
  for (const name of ["state.db", "state.db-wal", "state.db-shm"]) {
    try { chmodSync(join(jobDir, name), 0o600); } catch {}
  }
}

export function openJobDb(jobDir: string, readonly = false): DatabaseSync {
  const db = new DatabaseSync(join(jobDir, "state.db"), readonly ? { readOnly: true, timeout: 5_000 } : { timeout: 5_000 });
  if (!readonly) {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    lockJobDbPermissions(jobDir);
  }
  return db;
}

export function readProgressFromDb(db: DatabaseSync, phase: WorkspaceBackupJobPhase): WorkspaceBackupProgress {
  const scanned = Number((db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n);
  const committed = db.prepare("SELECT COUNT(*) AS chunks, COALESCE(SUM(entries_count), 0) AS entries, COALESCE(SUM(plain_bytes), 0) AS bytes FROM chunks WHERE status = 'committed'").get() as {
    chunks: number; entries: number; bytes: number;
  };
  const planned = db.prepare("SELECT COUNT(*) AS chunks, COALESCE(SUM(entries_count), 0) AS entries, COALESCE(SUM(plain_bytes), 0) AS bytes FROM chunks").get() as {
    chunks: number; entries: number; bytes: number;
  };
  const hasPlan = phase === "packing" || phase === "finalizing";
  const job = db.prepare("SELECT counters_json FROM job LIMIT 1").get() as { counters_json?: string } | undefined;
  let warningsCount = 0;
  if (job?.counters_json) {
    try {
      const c = JSON.parse(job.counters_json) as ScanCounters;
      warningsCount = (c.concurrentSkipped ?? 0) + (c.leftLinksTotal ?? c.leftLinks?.length ?? 0) + (c.leftProfilesTotal ?? c.leftProfiles?.length ?? 0);
    } catch {}
  }
  return {
    phase,
    scannedEntries: scanned,
    packedEntries: Number(committed.entries),
    totalEntries: hasPlan ? Number(planned.entries) : null,
    completedChunks: Number(committed.chunks),
    totalChunks: hasPlan ? Number(planned.chunks) : null,
    bytesProcessed: Number(committed.bytes),
    totalBytes: hasPlan ? Number(planned.bytes) : null,
    warningsCount,
  };
}

export function cleanupTmpFiles(jobDir: string): void {
  const chunks = join(jobDir, "chunks");
  if (existsSync(chunks)) {
    for (const name of readdirSync(chunks)) {
      if (name.endsWith(".tmp")) try { rmSync(join(chunks, name), { force: true }); } catch {}
    }
  }
  try { rmSync(join(jobDir, "core-stage"), { recursive: true, force: true }); } catch {}
}

export function buildJobStatusFromRow(
  db: DatabaseSync,
  row: JobStatusRow,
  hasHeldKey: boolean,
  sees: JobSees = SEES_NONE,
): WorkspaceBackupExportStatus | null {
  const now = Date.now();
  if (row.status === "cancelled") return { state: "cancelled" };
  if (row.expires_at <= now) return null;
  if (row.status === "ready") {
    const summary = row.summary_json ? JSON.parse(row.summary_json) as WorkspaceBackupSummary : undefined;
    return {
      state: "ready",
      id: row.id,
      filename: `OpenMausBot-${row.created_at_iso.slice(0, 10)}.ombbackup`,
      expiresInMs: row.expires_at - now,
      ...(summary ? { summary } : {}),
      archiveFormat: 2,
    };
  }
  if (row.status === "failed") {
    const errorParams = row.error_params_json ? JSON.parse(row.error_params_json) as Record<string, string | number> : undefined;
    const rawReasons = row.error_reasons_json ? JSON.parse(row.error_reasons_json) as WorkspaceBusyReason[] : undefined;
    return {
      state: "failed",
      error: row.error ?? "Backup failed.",
      ...(row.error_key ? { errorKey: row.error_key } : {}),
      ...(errorParams ? { errorParams } : {}),
      ...(row.error_code === WORKSPACE_BUSY_CODE && Array.isArray(rawReasons)
        ? { code: WORKSPACE_BUSY_CODE as typeof WORKSPACE_BUSY_CODE, reasons: busyReasonsSeenBy(rawReasons, sees) }
        : {}),
    };
  }
  const progress = readProgressFromDb(db, row.phase);
  const pauseReason = row.pause_reason === "user" || row.pause_reason === "interrupted" ? row.pause_reason : undefined;
  if (row.status === "paused") {
    return { state: hasHeldKey ? "paused" : "paused_needs_key", progress, resumable: true, ...(pauseReason ? { pauseReason } : {}) };
  }
  if (row.status === "paused_needs_key") {
    return { state: "paused_needs_key", progress, resumable: true, ...(pauseReason ? { pauseReason } : {}) };
  }
  return { state: "running", progress, resumable: true };
}
