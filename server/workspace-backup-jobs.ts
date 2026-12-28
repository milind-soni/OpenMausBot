import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import {
  WORKSPACE_BUSY_CODE, type WorkspaceBackupActiveExport, type WorkspaceBackupClientState,
  type WorkspaceBackupExportStatus, type WorkspaceBackupJobPhase, type WorkspaceBackupProgress,
} from "../shared/workspace-backup.ts";
import { userErrorFields } from "./user-errors.ts";
import { folder, passwordKey, UUID_V4 } from "./workspace-backup-common.ts";
import { NO_ROOM_TEXT } from "./workspace-backup-transfer.ts";
import {
  computeKeyCheck, DEFAULT_CHUNK_MAX_BYTES, DEFAULT_CHUNK_MAX_ENTRIES,
  verifyKeyCheck, type VirtualSegment,
} from "./workspace-backup-v2-format.ts";
import { serializePrivacy, snapshotCoreChunk } from "./workspace-backup-scanner.ts";
import {
  buildJobStatusFromRow, cleanupTmpFiles, JOB_SCHEMA_SQL, jobsBaseDir,
  openJobDb, readProgressFromDb, type JobSees, type JobStatusRow,
} from "./workspace-backup-job-store.ts";

const READY_TTL_MS = 60 * 60_000;
const PAUSED_TTL_MS = 24 * 60 * 60_000;
const FAILED_TTL_MS = 60 * 60_000;
const KEY_IDLE_TTL_MS = 30 * 60_000;
const SWEEP_THROTTLE_MS = 30_000;
const MIN_EXPORT_FREE_BYTES = 64 * 1024 ** 2;
const DEFAULT_MAX_PERSISTED_JOBS = 4;

const CONTROL_RUN = 0;
const CONTROL_PAUSE = 1;
const CONTROL_CANCEL = 2;

interface PendingOp {
  cancelled: boolean;
  paused: boolean;
  pauseReason?: "user" | "interrupted";
  done: Promise<void>;
}

interface LiveWorker {
  jobId: string;
  requestId: string;
  owner: string;
  worker: Worker;
  control: Int32Array;
  controlBuffer: SharedArrayBuffer;
  done: Promise<void>;
  progress?: WorkspaceBackupProgress;
  pauseReason?: "user" | "interrupted";
  sessionWatch?: ReturnType<typeof setInterval>;
}

interface HeldKey {
  key: Buffer;
  timer: ReturnType<typeof setTimeout>;
}

export interface BackupJobManagerOptions {
  dataDir: string;
  appVersion: string;
  readyTtlMs?: number;
  pausedTtlMs?: number;
  chunkMaxEntries?: number;
  chunkMaxBytes?: number;
  exportMaxMs?: number;
  sessionCheckMs?: number;
  freeBytes?: (directory: string) => number | null;
  maxJobs?: number;
}

export interface DownloadableV2Archive {
  jobId: string;
  filename: string;
  etag: string;
  totalBytes: number;
  segments: VirtualSegment[];
  touchExpiry: () => void;
  release: () => void;
}

const JOB_ROW_COLUMNS = "id, request_id, updated_at, status, phase, created_at_iso, expires_at, summary_json, error, error_key, error_params_json, error_code, error_reasons_json, pause_reason";

export class WorkspaceBackupJobManager {
  private readonly options: BackupJobManagerOptions;
  private readonly live = new Map<string, LiveWorker>();
  private readonly byRequest = new Map<string, string>();
  private readonly pendingStarts = new Map<string, PendingOp>();
  private readonly resuming = new Map<string, PendingOp>();
  private readonly heldKeys = new Map<string, HeldKey>();
  private readonly resumeFailures = new Map<string, { count: number; lockedUntil: number }>();
  private readonly activeDownloads = new Map<string, number>();
  private readonly deferredDeletes = new Set<string>();
  private readonly readyTtlMs: number;
  private readonly pausedTtlMs: number;
  private readonly chunkMaxEntries: number;
  private readonly chunkMaxBytes: number;
  private readonly maxJobs: number;
  private snapshotting = false;
  private strictExclusiveRunning = 0;
  private lastSweepAt = 0;

  constructor(options: BackupJobManagerOptions) {
    this.options = options;
    this.readyTtlMs = options.readyTtlMs ?? READY_TTL_MS;
    this.pausedTtlMs = options.pausedTtlMs ?? PAUSED_TTL_MS;
    this.chunkMaxEntries = options.chunkMaxEntries ?? DEFAULT_CHUNK_MAX_ENTRIES;
    this.chunkMaxBytes = options.chunkMaxBytes ?? DEFAULT_CHUNK_MAX_BYTES;
    this.maxJobs = options.maxJobs ?? DEFAULT_MAX_PERSISTED_JOBS;
    this.recoverOnStartup();
  }

  hasActiveWork(): boolean {
    return this.snapshotting || this.strictExclusiveRunning > 0 || this.pendingStarts.size > 0 || this.resuming.size > 0 || this.live.size > 0;
  }

  private holdKey(jobId: string, key: Buffer): void {
    this.dropKey(jobId);
    const copy = Buffer.from(key);
    const timer = setTimeout(() => {
      this.dropKey(jobId);
      const dir = join(jobsBaseDir(this.options.dataDir), jobId);
      if (!this.live.has(jobId) && existsSync(join(dir, "state.db"))) {
        try {
          const db = openJobDb(dir);
          try {
            db.prepare("UPDATE job SET status = 'paused_needs_key', updated_at = ? WHERE id = ? AND status = 'paused'").run(Date.now(), jobId);
          } finally { db.close(); }
        } catch {}
      }
    }, KEY_IDLE_TTL_MS);
    timer.unref();
    this.heldKeys.set(jobId, { key: copy, timer });
  }

  private dropKey(jobId: string): void {
    const held = this.heldKeys.get(jobId);
    if (!held) return;
    clearTimeout(held.timer);
    held.key.fill(0);
    this.heldKeys.delete(jobId);
  }

  private recoverOnStartup(): void {
    const base = jobsBaseDir(this.options.dataDir);
    if (!existsSync(base) || lstatSync(base).isSymbolicLink()) return;
    const now = Date.now();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_V4.test(entry.name)) continue;
      const jobDir = join(base, entry.name);
      const dbFile = join(jobDir, "state.db");
      if (!existsSync(dbFile)) {
        try { rmSync(jobDir, { recursive: true, force: true }); } catch {}
        continue;
      }
      cleanupTmpFiles(jobDir);
      let remove = false;
      try {
        const db = openJobDb(jobDir);
        try {
          const row = db.prepare("SELECT id, request_id, owner, status, phase, expires_at FROM job LIMIT 1").get() as {
            id: string; request_id: string; owner: string; status: string; phase: string; expires_at: number;
          } | undefined;
          const coreCommitted = row ? db.prepare("SELECT 1 FROM chunks WHERE chunk_index = 0 AND status = 'committed'").get() : undefined;
          if (!row || row.status === "cancelled" || row.expires_at <= now || row.phase === "snapshotting_core" || (row.status !== "failed" && !coreCommitted)) {
            remove = true;
          } else {
            if (row.status === "running" || row.status === "paused" || row.status === "queued") {
              db.prepare("UPDATE job SET status = 'paused_needs_key', pause_reason = COALESCE(pause_reason, 'interrupted'), expires_at = ?, updated_at = ? WHERE id = ?")
                .run(now + this.pausedTtlMs, now, row.id);
            }
            this.byRequest.set(`${row.owner}/${row.request_id}`, row.id);
          }
        } finally { db.close(); }
      } catch { remove = true; }
      if (remove) try { rmSync(jobDir, { recursive: true, force: true }); } catch {}
    }
  }

  private maybeSweep(): void {
    if (Date.now() - this.lastSweepAt >= SWEEP_THROTTLE_MS) this.sweep();
  }

  private removeJobDir(jobId: string): void {
    this.dropKey(jobId);
    this.resumeFailures.delete(jobId);
    if ((this.activeDownloads.get(jobId) ?? 0) > 0) {
      this.deferredDeletes.add(jobId);
      return;
    }
    this.deferredDeletes.delete(jobId);
    try { rmSync(join(jobsBaseDir(this.options.dataDir), jobId), { recursive: true, force: true }); } catch {}
  }

  sweep(): void {
    const now = Date.now();
    this.lastSweepAt = now;
    const base = jobsBaseDir(this.options.dataDir);
    if (!existsSync(base) || lstatSync(base).isSymbolicLink()) return;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_V4.test(entry.name)) continue;
      const jobId = entry.name;
      if (this.live.has(jobId) || this.resuming.has(jobId) || (this.activeDownloads.get(jobId) ?? 0) > 0) continue;
      const jobDir = join(base, jobId);
      let expired = false;
      let requestKey: string | null = null;
      try {
        const db = openJobDb(jobDir, true);
        try {
          const row = db.prepare("SELECT request_id, owner, status, expires_at FROM job LIMIT 1").get() as {
            request_id: string; owner: string; status: string; expires_at: number;
          } | undefined;
          if (!row || row.status === "cancelled" || row.expires_at <= now) {
            expired = true;
            if (row) requestKey = `${row.owner}/${row.request_id}`;
          }
        } finally { db.close(); }
      } catch { expired = true; }
      if (expired) {
        if (requestKey && this.byRequest.get(requestKey) === jobId) this.byRequest.delete(requestKey);
        this.removeJobDir(jobId);
      }
    }
  }

  private enforceJobQuota(): void {
    const base = jobsBaseDir(this.options.dataDir);
    if (!existsSync(base) || lstatSync(base).isSymbolicLink()) return;
    const dirs = readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory() && UUID_V4.test(entry.name));
    if (dirs.length < this.maxJobs) return;
    let remaining = dirs.length;
    for (const entry of dirs) {
      if (remaining < this.maxJobs) break;
      const jobId = entry.name;
      if (this.live.has(jobId) || this.resuming.has(jobId) || (this.activeDownloads.get(jobId) ?? 0) > 0) continue;
      const jobDir = join(base, jobId);
      let removable = false;
      let requestKey: string | null = null;
      try {
        const db = openJobDb(jobDir, true);
        try {
          const row = db.prepare("SELECT request_id, owner, status FROM job LIMIT 1").get() as {
            request_id: string; owner: string; status: string;
          } | undefined;
          if (!row || row.status === "failed" || row.status === "cancelled") {
            removable = true;
            if (row) requestKey = `${row.owner}/${row.request_id}`;
          }
        } finally { db.close(); }
      } catch { removable = true; }
      if (removable) {
        if (requestKey && this.byRequest.get(requestKey) === jobId) this.byRequest.delete(requestKey);
        this.removeJobDir(jobId);
        remaining--;
      }
    }
    if (remaining >= this.maxJobs) {
      throw Object.assign(new Error("There are already four backup files in progress. Restart or wait an hour before creating another."), { status: 409 });
    }
  }

  private resolveJobId(owner: string, requestId: string): string | null {
    const key = `${owner}/${requestId}`;
    const mapped = this.byRequest.get(key);
    if (mapped) {
      if (existsSync(join(jobsBaseDir(this.options.dataDir), mapped, "state.db"))) return mapped;
      this.byRequest.delete(key);
    }
    return null;
  }

  getStatus(owner: string, requestId: string, sees?: JobSees): WorkspaceBackupExportStatus | null {
    this.maybeSweep();
    const jobId = this.resolveJobId(owner, requestId);
    if (!jobId) return null;
    return this.readStatusByJobId(jobId, sees);
  }

  private readStatusByJobId(jobId: string, sees?: JobSees): WorkspaceBackupExportStatus | null {
    const active = this.live.get(jobId);
    if (active) {
      return { state: "running", ...(active.progress ? { progress: active.progress } : {}), resumable: true };
    }
    const jobDir = join(jobsBaseDir(this.options.dataDir), jobId);
    if (!existsSync(join(jobDir, "state.db"))) return null;
    const db = openJobDb(jobDir, true);
    try {
      const row = db.prepare(`SELECT ${JOB_ROW_COLUMNS} FROM job WHERE id = ?`).get(jobId) as JobStatusRow | undefined;
      if (!row) return null;
      return buildJobStatusFromRow(db, row, this.heldKeys.has(jobId), sees);
    } finally { db.close(); }
  }

  getActiveForOwner(owner: string, sees?: JobSees): WorkspaceBackupActiveExport | null {
    this.maybeSweep();
    const base = jobsBaseDir(this.options.dataDir);
    let best: { updatedAt: number; requestId: string; status: WorkspaceBackupExportStatus } | null = null;
    for (const [key, jobId] of this.byRequest) {
      if (!key.startsWith(`${owner}/`)) continue;
      const active = this.live.get(jobId);
      if (active) {
        return {
          requestId: active.requestId,
          status: { state: "running", ...(active.progress ? { progress: active.progress } : {}), resumable: true },
        };
      }
      const jobDir = join(base, jobId);
      if (!existsSync(join(jobDir, "state.db"))) continue;
      try {
        const db = openJobDb(jobDir, true);
        try {
          const row = db.prepare(`SELECT ${JOB_ROW_COLUMNS} FROM job WHERE id = ?`).get(jobId) as JobStatusRow | undefined;
          if (!row || row.status === "cancelled" || row.status === "failed") continue;
          const status = buildJobStatusFromRow(db, row, this.heldKeys.has(jobId), sees);
          if (!status || status.state === "failed" || status.state === "cancelled") continue;
          const updatedAt = row.updated_at ?? 0;
          if (!best || updatedAt > best.updatedAt) best = { updatedAt, requestId: row.request_id ?? "", status };
        } finally { db.close(); }
      } catch {}
    }
    return best ? { requestId: best.requestId, status: best.status } : null;
  }

  async start(params: {
    requestId: string;
    owner: string;
    password: string;
    clientState: WorkspaceBackupClientState;
    strictQuiesce?: boolean;
    exclusive: <T>(work: () => Promise<T>) => Promise<T>;
    stillAuthorized?: () => boolean;
    sees?: JobSees;
  }): Promise<WorkspaceBackupExportStatus> {
    this.sweep();
    const existing = this.getStatus(params.owner, params.requestId, params.sees);
    if (existing) return existing;
    if (this.hasActiveWork()) {
      throw Object.assign(new Error("Another backup operation is in progress. Wait for it to finish."), { status: 409 });
    }
    this.enforceJobQuota();
    const free = this.options.freeBytes?.(this.options.dataDir) ?? null;
    if (free !== null && free < MIN_EXPORT_FREE_BYTES) {
      throw Object.assign(new Error(NO_ROOM_TEXT), { status: 413 });
    }

    const requestKey = `${params.owner}/${params.requestId}`;
    let finishPending!: () => void;
    const pending: PendingOp = { cancelled: false, paused: false, done: new Promise<void>((resolve) => { finishPending = resolve; }) };
    this.pendingStarts.set(requestKey, pending);
    this.snapshotting = true;
    let pendingReleased = false;
    const releasePending = () => {
      if (pendingReleased) return;
      pendingReleased = true;
      this.snapshotting = false;
      this.pendingStarts.delete(requestKey);
      finishPending();
    };
    let handoffToStrict = false;
    const jobId = randomUUID();
    const salt = randomBytes(16);
    let masterKey: Buffer | undefined;
    let jobDir: string | undefined;

    try {
      masterKey = await passwordKey(params.password, salt);
      if (pending.cancelled) return { state: "cancelled" };
      const keyCheck = computeKeyCheck(masterKey, jobId, salt);
      jobDir = join(jobsBaseDir(this.options.dataDir, true), jobId);
      const now = Date.now();
      const createdAtIso = new Date(now).toISOString();

      folder(jobDir);
      const db = openJobDb(jobDir);
      try {
        db.exec(JOB_SCHEMA_SQL);
        db.prepare(`INSERT INTO job (
          id, request_id, owner, status, phase, created_at, created_at_iso, updated_at, expires_at,
          salt_hex, key_check, source_data_dir, app_version, client_state_json, counters_json,
          strict_quiesce, chunk_max_entries, chunk_max_bytes
        ) VALUES (?, ?, ?, 'running', 'snapshotting_core', ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`)
          .run(
            jobId, params.requestId, params.owner, now, createdAtIso, now, now + this.pausedTtlMs,
            salt.toString("hex"), keyCheck, resolve(this.options.dataDir), this.options.appVersion,
            JSON.stringify(params.clientState), params.strictQuiesce ? 1 : 0,
            this.chunkMaxEntries, this.chunkMaxBytes,
          );
      } finally { db.close(); }

      this.byRequest.set(requestKey, jobId);

      const snapshotCore = async (key: Buffer) => {
        const db1 = openJobDb(jobDir!);
        try {
          const { counters, privacy } = await snapshotCoreChunk({
            db: db1, dataDir: this.options.dataDir, jobDir: jobDir!, jobId, salt, masterKey: key,
          });
          db1.prepare("UPDATE job SET phase = 'scanning', privacy_json = ?, counters_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(serializePrivacy(privacy)), JSON.stringify(counters), Date.now(), jobId);
        } finally { db1.close(); }
      };

      if (params.strictQuiesce) {
        handoffToStrict = true;
        this.strictExclusiveRunning++;
        this.holdKey(jobId, masterKey);
        const keyCopy = Buffer.from(masterKey);
        void params.exclusive(async () => {
          await snapshotCore(keyCopy);
          if (pending.cancelled) {
            this.byRequest.delete(requestKey);
            this.removeJobDir(jobId);
            releasePending();
            return;
          }
          if (pending.paused) {
            const dbPause = openJobDb(jobDir!);
            try { dbPause.prepare("UPDATE job SET status = 'paused', pause_reason = ?, expires_at = ?, updated_at = ? WHERE id = ?").run(pending.pauseReason ?? "interrupted", Date.now() + this.pausedTtlMs, Date.now(), jobId); }
            finally { dbPause.close(); }
            releasePending();
            return;
          }
          const workerDone = this.spawnWorker(jobId, params.requestId, params.owner, keyCopy, true, params.stillAuthorized);
          releasePending();
          await workerDone;
        }).catch((error: unknown) => {
          if (pending.cancelled) {
            this.byRequest.delete(requestKey);
            this.removeJobDir(jobId);
          } else {
            this.recordFatalFailure(jobId, jobDir!, error);
          }
        }).finally(() => {
          releasePending();
          this.strictExclusiveRunning--;
          keyCopy.fill(0);
        });
        return { state: "running", progress: { phase: "snapshotting_core", scannedEntries: 0, packedEntries: 0, totalEntries: null, completedChunks: 0, totalChunks: null, bytesProcessed: 0, totalBytes: null, warningsCount: 0 }, resumable: true };
      }

      try {
        await params.exclusive(() => snapshotCore(masterKey!));
      } catch (error) {
        this.byRequest.delete(requestKey);
        this.removeJobDir(jobId);
        if (pending.cancelled) return { state: "cancelled" };
        throw error;
      }

      if (pending.cancelled) {
        this.byRequest.delete(requestKey);
        this.removeJobDir(jobId);
        return { state: "cancelled" };
      }

      this.holdKey(jobId, masterKey);
      if (pending.paused) {
        const dbPause = openJobDb(jobDir);
        try { dbPause.prepare("UPDATE job SET status = 'paused', pause_reason = ?, expires_at = ?, updated_at = ? WHERE id = ?").run(pending.pauseReason ?? "interrupted", Date.now() + this.pausedTtlMs, Date.now(), jobId); }
        finally { dbPause.close(); }
        return this.readStatusByJobId(jobId, params.sees) ?? { state: "paused", resumable: true, pauseReason: pending.pauseReason ?? "interrupted" };
      }

      void this.spawnWorker(jobId, params.requestId, params.owner, masterKey, false, params.stillAuthorized);
      return this.readStatusByJobId(jobId, params.sees) ?? { state: "running", resumable: true };
    } finally {
      masterKey?.fill(0);
      if (!handoffToStrict) releasePending();
    }
  }

  private recordFatalFailure(jobId: string, jobDir: string, error: unknown): void {
    this.dropKey(jobId);
    const message = error instanceof Error ? error.message : "Backup failed.";
    const fields = userErrorFields(error);
    const { code, reasons } = Object(error) as { code?: unknown; reasons?: unknown };
    const errorCode = code === WORKSPACE_BUSY_CODE ? WORKSPACE_BUSY_CODE : null;
    const errorReasons = errorCode && Array.isArray(reasons) ? JSON.stringify(reasons) : null;
    if (!existsSync(join(jobDir, "state.db"))) return;
    try {
      const db = openJobDb(jobDir);
      try {
        db.prepare("UPDATE job SET status = 'failed', error = ?, error_key = ?, error_params_json = ?, error_code = ?, error_reasons_json = ?, expires_at = ?, updated_at = ? WHERE id = ?")
          .run(message, fields.errorKey ?? null, fields.errorParams ? JSON.stringify(fields.errorParams) : null, errorCode, errorReasons, Date.now() + FAILED_TTL_MS, Date.now(), jobId);
      } finally { db.close(); }
    } catch {}
  }

  private seedProgress(jobDir: string, jobId: string): WorkspaceBackupProgress | undefined {
    try {
      const db = openJobDb(jobDir, true);
      try {
        const row = db.prepare("SELECT phase FROM job WHERE id = ?").get(jobId) as { phase: WorkspaceBackupJobPhase } | undefined;
        return row ? readProgressFromDb(db, row.phase) : undefined;
      } finally { db.close(); }
    } catch { return undefined; }
  }

  private spawnWorker(
    jobId: string,
    requestId: string,
    owner: string,
    masterKey: Buffer,
    strictQuiesce: boolean,
    stillAuthorized?: () => boolean,
  ): Promise<void> {
    const jobDir = join(jobsBaseDir(this.options.dataDir), jobId);
    const initialProgress = this.seedProgress(jobDir, jobId);
    const controlBuffer = new SharedArrayBuffer(4);
    const control = new Int32Array(controlBuffer);
    Atomics.store(control, 0, CONTROL_RUN);

    const source = new URL("./workspace-backup-job.worker.ts", import.meta.url);
    const workerKey = new Uint8Array(masterKey);
    const worker = new Worker(existsSync(source) ? source : new URL("./workspace-backup-job.worker.js", import.meta.url), {
      workerData: {
        dataDir: this.options.dataDir,
        jobDir,
        jobId,
        masterKey: workerKey,
        controlBuffer,
        strictQuiesce,
        chunkMaxEntries: this.chunkMaxEntries,
        chunkMaxBytes: this.chunkMaxBytes,
      },
      execArgv: [],
    });
    workerKey.fill(0);

    const liveEntry: LiveWorker = { jobId, requestId, owner, worker, control, controlBuffer, done: Promise.resolve(), progress: initialProgress };
    const timeout = setTimeout(() => {
      liveEntry.pauseReason ??= "interrupted";
      Atomics.store(control, 0, CONTROL_PAUSE);
    }, this.options.exportMaxMs ?? 6 * 60 * 60_000);
    timeout.unref();

    if (stillAuthorized) {
      liveEntry.sessionWatch = setInterval(() => {
        try {
          if (!stillAuthorized()) {
            this.dropKey(jobId);
            // A revoked session cannot authenticate again to resume its owner-scoped job.
            Atomics.store(control, 0, CONTROL_CANCEL);
          }
        } catch {}
      }, this.options.sessionCheckMs ?? 30_000);
      liveEntry.sessionWatch.unref();
    }

    liveEntry.done = new Promise<void>((resolveDone) => {
      let settled = false;
      let workerOutcome: string | undefined;
      const finish = (outcome?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (liveEntry.sessionWatch) clearInterval(liveEntry.sessionWatch);
        this.live.delete(jobId);

        if (outcome === "ready") {
          this.dropKey(jobId);
          try {
            const db = openJobDb(jobDir);
            try {
              db.prepare("UPDATE job SET expires_at = ? WHERE id = ?").run(Date.now() + this.readyTtlMs, jobId);
            } finally { db.close(); }
          } catch {}
        } else if (outcome === "paused") {
          try {
            const db = openJobDb(jobDir);
            try {
              const status = this.heldKeys.has(jobId) ? "paused" : "paused_needs_key";
              db.prepare("UPDATE job SET status = ?, pause_reason = ?, expires_at = ?, updated_at = ? WHERE id = ?")
                .run(status, liveEntry.pauseReason ?? "interrupted", Date.now() + this.pausedTtlMs, Date.now(), jobId);
            } finally { db.close(); }
          } catch {}
        } else if (outcome === "cancelled") {
          this.byRequest.delete(`${owner}/${requestId}`);
          this.removeJobDir(jobId);
        } else if (outcome === "failed") {
          this.dropKey(jobId);
          try {
            const db = openJobDb(jobDir);
            try {
              db.prepare("UPDATE job SET expires_at = ? WHERE id = ?").run(Date.now() + FAILED_TTL_MS, jobId);
            } finally { db.close(); }
          } catch {}
        } else {
          this.dropKey(jobId);
          cleanupTmpFiles(jobDir);
          if (existsSync(join(jobDir, "state.db"))) {
            try {
              const db = openJobDb(jobDir);
              try {
                db.prepare("UPDATE job SET status = 'paused_needs_key', pause_reason = 'interrupted', expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'")
                  .run(Date.now() + this.pausedTtlMs, Date.now(), jobId);
              } finally { db.close(); }
            } catch {}
          }
        }
        resolveDone();
      };

      worker.on("message", (msg: { type?: string; progress?: WorkspaceBackupProgress; outcome?: string }) => {
        if (msg.type === "progress" && msg.progress) liveEntry.progress = msg.progress;
        else if (msg.type === "done") workerOutcome = msg.outcome;
      });
      // Wait for worker exit so state.db handles are released before removeJobDir or resume touches jobDir (Windows EBUSY).
      worker.once("error", () => {});
      worker.once("exit", () => finish(workerOutcome));
    });

    this.live.set(jobId, liveEntry);
    return liveEntry.done;
  }

  async pause(owner: string, requestId: string, sees?: JobSees): Promise<WorkspaceBackupExportStatus> {
    const pending = this.pendingStarts.get(`${owner}/${requestId}`);
    if (pending) {
      pending.paused = true;
      pending.pauseReason = "user";
      await pending.done;
    }
    const jobId = this.resolveJobId(owner, requestId);
    if (!jobId) throw Object.assign(new Error("This backup export is no longer available."), { status: 404 });
    const resuming = this.resuming.get(jobId);
    if (resuming) {
      resuming.paused = true;
      resuming.pauseReason = "user";
      await resuming.done;
    }
    const active = this.live.get(jobId);
    if (active) {
      active.pauseReason = "user";
      Atomics.store(active.control, 0, CONTROL_PAUSE);
      await active.done;
    }
    const jobDir = join(jobsBaseDir(this.options.dataDir), jobId);
    if (existsSync(join(jobDir, "state.db"))) {
      try {
        const db = openJobDb(jobDir);
        try {
          db.prepare("UPDATE job SET pause_reason = 'user', updated_at = ? WHERE id = ? AND status IN ('paused', 'paused_needs_key')").run(Date.now(), jobId);
        } finally { db.close(); }
      } catch {}
    }
    const status = this.readStatusByJobId(jobId, sees);
    if (!status) throw Object.assign(new Error("This backup export is no longer available."), { status: 404 });
    return status;
  }

  async resume(params: {
    owner: string;
    requestId: string;
    password?: string;
    automatic?: boolean;
    exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
    stillAuthorized?: () => boolean;
    sees?: JobSees;
  }): Promise<WorkspaceBackupExportStatus> {
    this.maybeSweep();
    const requestKey = `${params.owner}/${params.requestId}`;
    const jobId = this.resolveJobId(params.owner, params.requestId);
    if (!jobId) throw Object.assign(new Error("This backup export is no longer available. Start another export."), { status: 404 });
    if (this.live.has(jobId)) return this.readStatusByJobId(jobId, params.sees) ?? { state: "running", resumable: true };
    if (this.hasActiveWork()) {
      throw Object.assign(new Error("Another backup operation is in progress. Wait for it to finish."), { status: 409 });
    }
    const failState = this.resumeFailures.get(jobId);
    if (failState && failState.lockedUntil > Date.now()) {
      throw Object.assign(new Error("Too many incorrect password attempts. Wait a moment and try again."), { status: 429 });
    }

    let finishResume!: () => void;
    const pendingResume: PendingOp = { cancelled: false, paused: false, done: new Promise<void>((resolve) => { finishResume = resolve; }) };
    this.resuming.set(jobId, pendingResume);
    let resumeReleased = false;
    const releaseResume = () => {
      if (resumeReleased) return;
      resumeReleased = true;
      this.resuming.delete(jobId);
      finishResume();
    };
    let handoffToStrict = false;
    let keyToUse: Buffer | null = null;
    try {
      const jobDir = join(jobsBaseDir(this.options.dataDir), jobId);
      cleanupTmpFiles(jobDir);
      const db = openJobDb(jobDir);
      let saltHex: string;
      let keyCheck: string;
      let strictQuiesce: boolean;
      try {
        const row = db.prepare("SELECT status, pause_reason, expires_at, salt_hex, key_check, strict_quiesce FROM job WHERE id = ?").get(jobId) as {
          status: string; pause_reason: string | null; expires_at: number; salt_hex: string; key_check: string; strict_quiesce: number;
        } | undefined;
        if (!row || row.expires_at <= Date.now()) {
          throw Object.assign(new Error("This backup export is no longer available. Start another export."), { status: 404 });
        }
        if (row.status === "ready") {
          const ready = this.readStatusByJobId(jobId, params.sees);
          if (!ready) throw Object.assign(new Error("This backup export is no longer available. Start another export."), { status: 404 });
          return ready;
        }
        if (row.status !== "paused" && row.status !== "paused_needs_key") {
          throw Object.assign(new Error("This backup export cannot be resumed."), { status: 409 });
        }
        if (params.automatic && row.pause_reason === "user") {
          throw Object.assign(new Error("This backup export was paused by the user."), { status: 409, code: "user-paused" });
        }
        saltHex = row.salt_hex;
        keyCheck = row.key_check;
        strictQuiesce = row.strict_quiesce === 1;
      } finally { db.close(); }

      const markPausedReason = (reason: "user" | "interrupted") => {
        try {
          const dbWrite = openJobDb(jobDir);
          try {
            dbWrite.prepare("UPDATE job SET pause_reason = ?, updated_at = ? WHERE id = ? AND status IN ('paused', 'paused_needs_key')")
              .run(reason, Date.now(), jobId);
          } finally { dbWrite.close(); }
        } catch {}
      };
      const markRunning = () => {
        const dbWrite = openJobDb(jobDir);
        try {
          const sql = params.automatic
            ? "UPDATE job SET status = 'running', pause_reason = NULL, expires_at = ?, updated_at = ? WHERE id = ? AND status IN ('paused', 'paused_needs_key') AND COALESCE(pause_reason, '') != 'user'"
            : "UPDATE job SET status = 'running', pause_reason = NULL, expires_at = ?, updated_at = ? WHERE id = ? AND status IN ('paused', 'paused_needs_key')";
          const updated = dbWrite.prepare(sql).run(Date.now() + this.pausedTtlMs, Date.now(), jobId);
          if (updated.changes === 0) {
            throw Object.assign(
              new Error(params.automatic ? "This backup export was paused by the user." : "This backup export cannot be resumed."),
              { status: 409, ...(params.automatic ? { code: "user-paused" } : {}) },
            );
          }
        } finally { dbWrite.close(); }
      };

      const held = this.heldKeys.get(jobId);
      if (held) {
        keyToUse = Buffer.from(held.key);
      } else {
        if (!params.password) {
          throw Object.assign(new Error("Enter the backup password to resume this export."), { status: 400 });
        }
        const salt = Buffer.from(saltHex, "hex");
        const derived = await passwordKey(params.password, salt);
        if (pendingResume.cancelled) {
          derived.fill(0);
          this.byRequest.delete(requestKey);
          this.removeJobDir(jobId);
          return { state: "cancelled" };
        }
        if (!verifyKeyCheck(derived, jobId, salt, keyCheck)) {
          derived.fill(0);
          const count = (this.resumeFailures.get(jobId)?.count ?? 0) + 1;
          const lockMs = count >= 3 ? Math.min(30_000, 2_000 * 2 ** (count - 3)) : 0;
          this.resumeFailures.set(jobId, { count, lockedUntil: lockMs ? Date.now() + lockMs : 0 });
          throw Object.assign(new Error("The backup password does not match this paused backup."), { status: 400 });
        }
        this.resumeFailures.delete(jobId);
        if (pendingResume.paused) {
          derived.fill(0);
          markPausedReason(pendingResume.pauseReason ?? "interrupted");
          return this.readStatusByJobId(jobId, params.sees) ?? { state: "paused_needs_key", resumable: true, pauseReason: pendingResume.pauseReason ?? "interrupted" };
        }
        keyToUse = derived;
        this.holdKey(jobId, derived);
      }

      if (pendingResume.cancelled) {
        this.byRequest.delete(requestKey);
        this.removeJobDir(jobId);
        return { state: "cancelled" };
      }
      if (pendingResume.paused) {
        markPausedReason(pendingResume.pauseReason ?? "interrupted");
        return this.readStatusByJobId(jobId, params.sees) ?? { state: "paused", resumable: true, pauseReason: pendingResume.pauseReason ?? "interrupted" };
      }

      if (strictQuiesce && params.exclusive) {
        handoffToStrict = true;
        this.strictExclusiveRunning++;
        const keyCopy = Buffer.from(keyToUse);
        let startedStrictWorker = false;
        void params.exclusive(async () => {
          if (pendingResume.cancelled) {
            this.byRequest.delete(requestKey);
            this.removeJobDir(jobId);
            releaseResume();
            return;
          }
          if (pendingResume.paused) {
            markPausedReason(pendingResume.pauseReason ?? "interrupted");
            releaseResume();
            return;
          }
          markRunning();
          startedStrictWorker = true;
          const workerDone = this.spawnWorker(jobId, params.requestId, params.owner, keyCopy, true, params.stillAuthorized);
          releaseResume();
          await workerDone;
        }).catch((error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          const keepPaused = code === WORKSPACE_BUSY_CODE || code === "user-paused";
          if (!pendingResume.cancelled && (startedStrictWorker || !keepPaused)) {
            this.recordFatalFailure(jobId, jobDir, error);
          }
        }).finally(() => {
          releaseResume();
          this.strictExclusiveRunning--;
          keyCopy.fill(0);
        });
        return { state: "running", ...(this.seedProgress(jobDir, jobId) ? { progress: this.seedProgress(jobDir, jobId) } : {}), resumable: true };
      }

      markRunning();
      void this.spawnWorker(jobId, params.requestId, params.owner, keyToUse, strictQuiesce, params.stillAuthorized);
      return this.readStatusByJobId(jobId, params.sees) ?? { state: "running", resumable: true };
    } finally {
      keyToUse?.fill(0);
      if (!handoffToStrict) releaseResume();
    }
  }

  async cancel(owner: string, requestId: string): Promise<void> {
    const requestKey = `${owner}/${requestId}`;
    const pending = this.pendingStarts.get(requestKey);
    if (pending) {
      pending.cancelled = true;
      await pending.done;
    }
    const jobId = this.resolveJobId(owner, requestId);
    if (!jobId) return;
    const resuming = this.resuming.get(jobId);
    if (resuming) {
      resuming.cancelled = true;
      await resuming.done;
    }
    const active = this.live.get(jobId);
    if (active) {
      Atomics.store(active.control, 0, CONTROL_CANCEL);
      await active.done;
    }
    this.byRequest.delete(requestKey);
    this.removeJobDir(jobId);
  }

  getDownload(artifactId: string, owner: string): DownloadableV2Archive | null {
    if (!UUID_V4.test(artifactId)) return null;
    this.maybeSweep();
    if (this.deferredDeletes.has(artifactId)) return null;
    const jobDir = join(jobsBaseDir(this.options.dataDir), artifactId);
    if (!existsSync(join(jobDir, "state.db"))) return null;
    const db = openJobDb(jobDir, true);
    try {
      const row = db.prepare("SELECT id, owner, status, created_at_iso, expires_at, total_archive_bytes, header_hex, footer_hex, index_bytes, etag FROM job WHERE id = ?").get(artifactId) as {
        id: string; owner: string; status: string; created_at_iso: string; expires_at: number;
        total_archive_bytes: number; header_hex: string; footer_hex: string; index_bytes: number; etag: string;
      } | undefined;
      if (!row || row.owner !== owner || row.status !== "ready" || row.expires_at <= Date.now()) return null;
      const chunks = db.prepare("SELECT file_name, cipher_bytes FROM chunks WHERE status = 'committed' ORDER BY chunk_index").all() as Array<{
        file_name: string; cipher_bytes: number;
      }>;
      const chunksDir = join(jobDir, "chunks");
      const header = Buffer.from(row.header_hex, "hex");
      const footer = Buffer.from(row.footer_hex, "hex");
      const segments: VirtualSegment[] = [
        { buffer: header, length: header.length },
        ...chunks.map((chunk) => ({ path: join(chunksDir, chunk.file_name), length: chunk.cipher_bytes })),
        { path: join(chunksDir, "index.ombpart"), length: row.index_bytes },
        { buffer: footer, length: footer.length },
      ];
      this.activeDownloads.set(row.id, (this.activeDownloads.get(row.id) ?? 0) + 1);
      let released = false;
      return {
        jobId: row.id,
        filename: `OpenMausBot-${row.created_at_iso.slice(0, 10)}.ombbackup`,
        etag: row.etag,
        totalBytes: row.total_archive_bytes,
        segments,
        touchExpiry: () => {
          try {
            const wdb = openJobDb(jobDir);
            try {
              const next = Math.max(row.expires_at, Date.now() + this.readyTtlMs);
              wdb.prepare("UPDATE job SET expires_at = ? WHERE id = ?").run(next, row.id);
            } finally { wdb.close(); }
          } catch {}
        },
        release: () => {
          if (released) return;
          released = true;
          const left = (this.activeDownloads.get(row.id) ?? 1) - 1;
          if (left <= 0) {
            this.activeDownloads.delete(row.id);
            if (this.deferredDeletes.has(row.id)) this.removeJobDir(row.id);
          } else {
            this.activeDownloads.set(row.id, left);
          }
        },
      };
    } finally { db.close(); }
  }

  async shutdown(): Promise<void> {
    const starting = [...this.pendingStarts.values()];
    for (const pending of starting) { pending.paused = true; pending.pauseReason ??= "interrupted"; }
    const resumingOps = [...this.resuming.values()];
    for (const op of resumingOps) { op.paused = true; op.pauseReason ??= "interrupted"; }
    await Promise.allSettled([...starting, ...resumingOps].map((pending) => pending.done));
    const running = [...this.live.values()];
    for (const active of running) {
      active.pauseReason ??= "interrupted";
      Atomics.store(active.control, 0, CONTROL_PAUSE);
    }
    await Promise.allSettled(running.map((active) => active.done));
    for (const jobId of this.heldKeys.keys()) this.dropKey(jobId);
  }
}
