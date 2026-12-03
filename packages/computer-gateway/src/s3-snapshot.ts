/**
 * S3 workspace snapshot module for computer-gateway.
 *
 * Opt-in S3-backed workspace persistence. When configured, the gateway
 * restores the workspace from the latest snapshot before listening,
 * periodically syncs changes, and final-syncs on orderly shutdown.
 *
 * All-or-nothing env config. No-S3 mode (no env vars) is a no-op.
 */

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { open, unlink, stat, rmdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface S3SnapshotConfig {
  bucket: string;
  prefix: string;
  region: string;
  computerUid: string;
  syncIntervalSeconds: number;
  snapshotRetention: number;
  maxArchiveBytes: number;
}

export interface S3SnapshotState {
  /** Whether S3 mode is active */
  enabled: boolean;
  /** Current conflict/lock state */
  conflict: boolean;
  /** Last successful sync timestamp (epoch ms) or 0 */
  lastSyncTime: number;
  /** Last error message (safe, no secrets) */
  lastError: string | null;
  /** Current generation number */
  generation: number;
}

export interface Clock {
  now(): number;
}

export interface Timer {
  (callback: () => void, ms: number): { clear: () => void };
}

export interface S3ClientFactory {
  createClient(config: S3SnapshotConfig): S3Client;
}

export interface WorkspaceArchiver {
  createArchive(workspace: string, destPath: string, maxBytes: number): Promise<void>;
  extractArchive(srcPath: string, workspace: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Default implementations
// ---------------------------------------------------------------------------

export const realClock: Clock = { now: () => Date.now() };

export const realTimer: Timer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  handle.unref();
  return { clear: () => clearTimeout(handle) };
};

export const realS3ClientFactory: S3ClientFactory = {
  createClient(config: S3SnapshotConfig): S3Client {
    return new S3Client({ region: config.region });
  },
};

// ---------------------------------------------------------------------------
// Exclusion patterns for tar
// ---------------------------------------------------------------------------

const EXCLUDE_PATTERNS = [
  "node_modules",
  ".cache",
  "Cache",
  "Code Cache",
  "GPUCache",
  ".npm",
  ".pnpm",
  "__pycache__",
  ".git",
  ".svn",
  ".hg",
];

function shouldExclude(entryPath: string): boolean {
  const parts = entryPath.split("/");
  for (const part of parts) {
    if (EXCLUDE_PATTERNS.includes(part)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Default archiver using tar (from root deps)
// ---------------------------------------------------------------------------

export const realArchiver: WorkspaceArchiver = {
  async createArchive(workspace: string, destPath: string, maxBytes: number): Promise<void> {
    const { create } = await import("tar");
    // tar's create doesn't support maxSize natively; we use filter + post-check
    const tmpPath = destPath + ".tmp";
    await create(
      {
        file: tmpPath,
        cwd: workspace,
        portable: true,
        gzip: true,
        filter: (path: string) => !shouldExclude(path),
      },
      ["."]
    );
    // Check size after creation
    const st = await stat(tmpPath);
    if (st.size > maxBytes) {
      await unlink(tmpPath).catch(() => {});
      throw new Error(`Archive size ${st.size} exceeds max ${maxBytes} bytes`);
    }
    await unlink(destPath).catch(() => {});
    const { rename: fsRename } = await import("node:fs/promises");
    await fsRename(tmpPath, destPath);
  },

  async extractArchive(srcPath: string, workspace: string): Promise<void> {
    const { extract } = await import("tar");
    await extract({
      file: srcPath,
      cwd: workspace,
      portable: true,
    });
  },
};

// ---------------------------------------------------------------------------
// S3 key helpers
// ---------------------------------------------------------------------------

function workspacePrefix(config: S3SnapshotConfig): string {
  return `${config.prefix}/workspaces/${config.computerUid}`;
}

function leaseKey(config: S3SnapshotConfig): string {
  return `${workspacePrefix(config)}/lease`;
}

function manifestKey(config: S3SnapshotConfig): string {
  return `${workspacePrefix(config)}/manifest.json`;
}

function archiveKey(config: S3SnapshotConfig, generation: number): string {
  return `${workspacePrefix(config)}/snapshots/${generation}.tar.gz`;
}

// ---------------------------------------------------------------------------
// Env parsing
// ---------------------------------------------------------------------------

export function parseS3Config(): S3SnapshotConfig | null {
  const bucket = process.env.OMB_WORKSPACE_S3_BUCKET;
  const prefix = process.env.OMB_WORKSPACE_S3_PREFIX;
  const region = process.env.OMB_WORKSPACE_S3_REGION;
  const computerUid = process.env.OMB_WORKSPACE_S3_COMPUTER_UID;

  // All-or-nothing: if any of the required vars are missing, no S3 mode
  if (!bucket && !prefix && !region && !computerUid) {
    return null;
  }

  if (!bucket || !prefix || !region || !computerUid) {
    throw new Error(
      "S3 snapshot config: all of OMB_WORKSPACE_S3_BUCKET, OMB_WORKSPACE_S3_PREFIX, " +
        "OMB_WORKSPACE_S3_REGION, OMB_WORKSPACE_S3_COMPUTER_UID must be set together"
    );
  }

  const syncIntervalSeconds = parsePositiveInt(
    process.env.OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS,
    300
  );
  if (syncIntervalSeconds < 10 || syncIntervalSeconds > 86400) {
    throw new Error(
      `OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS must be between 10 and 86400, got ${syncIntervalSeconds}`
    );
  }

  const snapshotRetention = parsePositiveInt(
    process.env.OMB_WORKSPACE_S3_SNAPSHOT_RETENTION,
    3
  );
  if (snapshotRetention < 1 || snapshotRetention > 100) {
    throw new Error(
      `OMB_WORKSPACE_S3_SNAPSHOT_RETENTION must be between 1 and 100, got ${snapshotRetention}`
    );
  }

  const maxArchiveBytes = parsePositiveInt(
    process.env.OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES,
    1073741824
  );
  if (maxArchiveBytes < 1024 || maxArchiveBytes > 1099511627776) {
    throw new Error(
      `OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES must be between 1024 and 1099511627776, got ${maxArchiveBytes}`
    );
  }

  return {
    bucket,
    prefix,
    region,
    computerUid,
    syncIntervalSeconds,
    snapshotRetention,
    maxArchiveBytes,
  };
}

function parsePositiveInt(value: string | undefined, defaultVal: number): number {
  if (value === undefined || value === "") return defaultVal;
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid numeric value: ${value}`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Owner token
// ---------------------------------------------------------------------------

function generateOwnerToken(): string {
  return randomBytes(32).toString("hex");
}

// ---------------------------------------------------------------------------
// AWS SDK precondition error detection
// ---------------------------------------------------------------------------

function isPreconditionFailed(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  // AWS SDK v3 throws with name "PreconditionFailed" and status 412
  if (e.name === "PreconditionFailed") return true;
  const meta = e.$metadata as Record<string, unknown> | undefined;
  if (meta && meta.httpStatusCode === 412) return true;
  return false;
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ---------------------------------------------------------------------------
// S3SnapshotManager
// ---------------------------------------------------------------------------

export interface S3SnapshotManager {
  /** Restore workspace from S3 before listen. Must be called exactly once. */
  restore(): Promise<void>;
  /** Start periodic sync timer. Safe to call multiple times. */
  startPeriodicSync(): void;
  /** Stop periodic sync timer. */
  stopPeriodicSync(): void;
  /** Perform a single sync cycle (for testing). */
  sync(): Promise<void>;
  /** Final sync on orderly shutdown. Bounded timeout. */
  finalSync(timeoutMs: number): Promise<void>;
  /** Release lease (called during close). */
  releaseLease(): Promise<void>;
  /** Current state snapshot */
  getState(): S3SnapshotState;
  /** Whether exec is refused due to conflict */
  isConflict(): boolean;
  /** Health info for /health endpoint */
  healthInfo(): Record<string, unknown>;
  /** Capabilities additions */
  capabilitiesAdditions(): Record<string, unknown>;
}

interface LeaseInfo {
  owner: string;
  expiresAt: number;
  etag: string;
}

interface Manifest {
  generation: number;
  archiveKey: string;
  archiveBytes: number;
  createdAt: string;
}

export function createS3SnapshotManager(
  config: S3SnapshotConfig,
  workspace: string,
  deps?: {
    clock?: Clock;
    timer?: Timer;
    s3ClientFactory?: S3ClientFactory;
    archiver?: WorkspaceArchiver;
    s3Client?: S3Client;
  }
): S3SnapshotManager {
  const clock = deps?.clock ?? realClock;
  const timerFn = deps?.timer ?? realTimer;
  const s3Client =
    deps?.s3Client ??
    (deps?.s3ClientFactory ?? realS3ClientFactory).createClient(config);
  const archiver = deps?.archiver ?? realArchiver;

  const ownerToken = generateOwnerToken();
  const leaseDurationMs = config.syncIntervalSeconds * 1000 * 3; // 3x refresh interval

  let state: S3SnapshotState = {
    enabled: true,
    conflict: false,
    lastSyncTime: 0,
    lastError: null,
    generation: 0,
  };

  let leaseInfo: LeaseInfo | null = null;
  let manifestEtag: string | null = null;
  let periodicTimer: { clear: () => void } | null = null;
  let syncing = false;
  let restored = false;
  let closed = false;

  // -----------------------------------------------------------------------
  // S3 helpers
  // -----------------------------------------------------------------------

  async function s3Put(
    key: string,
    body: Buffer,
    contentType: string,
    ifMatch?: string,
    ifNoneMatch?: string
  ): Promise<{ etag: string } | { preconditionFailed: true }> {
    try {
      const input: Record<string, unknown> = {
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      };
      if (ifMatch !== undefined) input.IfMatch = ifMatch;
      if (ifNoneMatch !== undefined) input.IfNoneMatch = ifNoneMatch;
      const cmd = new PutObjectCommand(input as any);
      const result = await s3Client.send(cmd);
      return { etag: result.ETag ?? "" };
    } catch (err: unknown) {
      if (isPreconditionFailed(err)) {
        return { preconditionFailed: true };
      }
      throw err;
    }
  }

  async function s3Get(
    key: string
  ): Promise<{ body: Buffer; etag: string } | null> {
    try {
      const cmd = new GetObjectCommand({ Bucket: config.bucket, Key: key });
      const result = await s3Client.send(cmd);
      const body = await result.Body?.transformToByteArray();
      if (!body) return null;
      return { body: Buffer.from(body), etag: result.ETag ?? "" };
    } catch (err: unknown) {
      const e = err as Record<string, unknown>;
      if (e.name === "NoSuchKey" || (e.$metadata as Record<string, unknown> | undefined)?.httpStatusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async function s3List(
    prefix: string
  ): Promise<Array<{ key: string; etag?: string }>> {
    const results: Array<{ key: string; etag?: string }> = [];
    let continuationToken: string | undefined;
    do {
      const cmd = new ListObjectsV2Command({
        Bucket: config.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });
      const result = await s3Client.send(cmd);
      if (result.Contents) {
        for (const obj of result.Contents) {
          if (obj.Key) {
            results.push({ key: obj.Key, etag: obj.ETag });
          }
        }
      }
      continuationToken = result.NextContinuationToken;
    } while (continuationToken);
    return results;
  }

  async function s3Delete(key: string): Promise<void> {
    const cmd = new DeleteObjectCommand({ Bucket: config.bucket, Key: key });
    await s3Client.send(cmd);
  }

  // -----------------------------------------------------------------------
  // Lease management
  // -----------------------------------------------------------------------

  async function acquireLease(): Promise<void> {
    const leaseBody = JSON.stringify({
      owner: ownerToken,
      expiresAt: clock.now() + leaseDurationMs,
    });
    const leaseK = leaseKey(config);

    // Try to create lease with IfNoneMatch (fails if exists)
    let result = await s3Put(leaseK, Buffer.from(leaseBody, "utf8"), "application/json", undefined, "*");
    if (!("preconditionFailed" in result)) {
      // Fresh lease acquired
      leaseInfo = {
        owner: ownerToken,
        expiresAt: clock.now() + leaseDurationMs,
        etag: result.etag,
      };
      return;
    }

    // Lease exists - read it
    const existing = await s3Get(leaseK);
    if (!existing) {
      // Race: lease was deleted between put and get, retry
      result = await s3Put(leaseK, Buffer.from(leaseBody, "utf8"), "application/json", undefined, "*");
      if (!("preconditionFailed" in result)) {
        leaseInfo = {
          owner: ownerToken,
          expiresAt: clock.now() + leaseDurationMs,
          etag: result.etag,
        };
        return;
      }
      throw new Error("Failed to acquire lease: concurrent write detected");
    }

    // Parse existing lease
    let existingLease: { owner?: string; expiresAt?: number };
    try {
      existingLease = JSON.parse(existing.body.toString("utf8"));
    } catch {
      // Corrupt lease - try to overwrite
      result = await s3Put(leaseK, Buffer.from(leaseBody, "utf8"), "application/json", undefined, "*");
      if (!("preconditionFailed" in result)) {
        leaseInfo = {
          owner: ownerToken,
          expiresAt: clock.now() + leaseDurationMs,
          etag: result.etag,
        };
        return;
      }
      throw new Error("Failed to acquire lease: corrupt existing lease");
    }

    if (existingLease.expiresAt && existingLease.expiresAt > clock.now()) {
      // Lease is still valid - not ours
      throw new Error(
        `Workspace lease held by another owner, expires at ${new Date(existingLease.expiresAt).toISOString()}`
      );
    }

    // Stale lease - take over with conditional put using read ETag
    const takeoverBody = JSON.stringify({
      owner: ownerToken,
      expiresAt: clock.now() + leaseDurationMs,
    });
    result = await s3Put(
      leaseK,
      Buffer.from(takeoverBody, "utf8"),
      "application/json",
      existing.etag
    );
    if ("preconditionFailed" in result) {
      throw new Error("Failed to acquire lease: stale lease takeover failed (concurrent modification)");
    }
    leaseInfo = {
      owner: ownerToken,
      expiresAt: clock.now() + leaseDurationMs,
      etag: result.etag,
    };
  }

  async function refreshLease(): Promise<void> {
    if (!leaseInfo) return;
    const leaseBody = JSON.stringify({
      owner: ownerToken,
      expiresAt: clock.now() + leaseDurationMs,
    });
    const result = await s3Put(
      leaseKey(config),
      Buffer.from(leaseBody, "utf8"),
      "application/json",
      leaseInfo.etag
    );
    if ("preconditionFailed" in result) {
      // 412 PreconditionFailed - lease was taken
      state.conflict = true;
      state.lastError = "Lease lost: another owner acquired the lease";
      leaseInfo = null;
      stopPeriodicSyncInternal();
      return;
    }
    leaseInfo = {
      owner: ownerToken,
      expiresAt: clock.now() + leaseDurationMs,
      etag: result.etag,
    };
  }

  async function releaseLeaseInternal(): Promise<void> {
    if (!leaseInfo) return;
    try {
      await s3Delete(leaseKey(config));
    } catch {
      // Best-effort release
    }
    leaseInfo = null;
  }

  // -----------------------------------------------------------------------
  // Manifest management
  // -----------------------------------------------------------------------

  async function readManifest(): Promise<{ manifest: Manifest | null; etag: string | null }> {
    const existing = await s3Get(manifestKey(config));
    if (!existing) return { manifest: null, etag: null };
    try {
      const manifest = JSON.parse(existing.body.toString("utf8")) as Manifest;
      return { manifest, etag: existing.etag ?? null };
    } catch {
      return { manifest: null, etag: null };
    }
  }

  async function writeManifest(
    manifest: Manifest,
    baselineEtag: string | null
  ): Promise<string | null> {
    const body = Buffer.from(JSON.stringify(manifest), "utf8");
    let result: { etag: string } | { preconditionFailed: true };
    if (baselineEtag) {
      result = await s3Put(
        manifestKey(config),
        body,
        "application/json",
        baselineEtag
      );
    } else {
      result = await s3Put(
        manifestKey(config),
        body,
        "application/json",
        undefined,
        "*"
      );
    }
    if ("preconditionFailed" in result) {
      // 412 PreconditionFailed - conflict
      state.conflict = true;
      state.lastError = "Manifest conflict: another writer updated the manifest";
      stopPeriodicSyncInternal();
      return null;
    }
    manifestEtag = result.etag;
    return result.etag;
  }

  // -----------------------------------------------------------------------
  // Snapshot cleanup
  // -----------------------------------------------------------------------

  async function cleanupOldSnapshots(currentGeneration: number): Promise<void> {
    const snapPrefix = `${workspacePrefix(config)}/snapshots/`;
    const objects = await s3List(snapPrefix);
    // Sort by key (generation number ascending)
    objects.sort((a, b) => a.key.localeCompare(b.key));

    const retention = config.snapshotRetention;
    if (objects.length <= retention) return;

    // Keep the most recent `retention` snapshots
    const toDelete = objects.slice(0, objects.length - retention);
    for (const obj of toDelete) {
      // Never delete the current generation's archive
      if (obj.key === archiveKey(config, currentGeneration)) continue;
      try {
        await s3Delete(obj.key);
      } catch {
        // Best-effort cleanup
      }
    }
  }

  // -----------------------------------------------------------------------
  // Core sync logic
  // -----------------------------------------------------------------------

  async function doSync(): Promise<void> {
    if (syncing) return;
    syncing = true;
    try {
      await refreshLease();
      if (state.conflict) return;

      // Create archive
      const tmpDir = await mkdtemp(join(tmpdir(), "omb-s3-snapshot-"));
      const archivePath = join(tmpDir, "snapshot.tar.gz");
      try {
        await archiver.createArchive(workspace, archivePath, config.maxArchiveBytes);
      } catch (err: unknown) {
        state.lastError = `Archive creation failed: ${safeErrorMessage(err)}`;
        try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
        try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
        return;
      }

      const st = await stat(archivePath);
      const archiveBytes = st.size;

      // Read current manifest to get next generation
      const { manifest: currentManifest } = await readManifest();
      const nextGeneration = (currentManifest?.generation ?? 0) + 1;
      const archiveK = archiveKey(config, nextGeneration);

      // Upload archive first (immutable)
      const archiveBody = await readFileToBuffer(archivePath);
      try {
        await s3Put(archiveK, archiveBody, "application/gzip");
      } catch (err: unknown) {
        state.lastError = `Archive upload failed: ${safeErrorMessage(err)}`;
        try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
        try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
        return;
      }

      // Confirm lease ownership before writing manifest
      if (!leaseInfo) {
        state.lastError = "Lease lost before manifest write";
        try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
        try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
        return;
      }

      // Write manifest conditionally
      const newManifest: Manifest = {
        generation: nextGeneration,
        archiveKey: archiveK,
        archiveBytes,
        createdAt: new Date(clock.now()).toISOString(),
      };

      // Use our tracked manifestEtag for conditional write (detects concurrent writes)
      const newEtag = await writeManifest(newManifest, manifestEtag);
      if (newEtag === null) {
        // Conflict - archive is orphaned (harmless)
        try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
        try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
        return;
      }

      // Success - update state
      state.generation = nextGeneration;
      state.lastSyncTime = clock.now();
      state.lastError = null;
      state.conflict = false;

      // Best-effort cleanup of old snapshots
      try {
        await cleanupOldSnapshots(nextGeneration);
      } catch {
        // Non-fatal
      }

      // Cleanup temp file
      try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
      try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
    } finally {
      syncing = false;
    }
  }

  async function readFileToBuffer(path: string): Promise<Buffer> {
    const fd = await open(path, constants.O_RDONLY);
    try {
      const stats = await fd.stat();
      const buf = Buffer.allocUnsafe(stats.size);
      await fd.read(buf, 0, stats.size, 0);
      return buf;
    } finally {
      await fd.close();
    }
  }

  // -----------------------------------------------------------------------
  // Restore
  // -----------------------------------------------------------------------

  async function doRestore(): Promise<void> {
    // Acquire lease first
    await acquireLease();

    // Read manifest
    const { manifest, etag: manifestEtagFromRead } = await readManifest();
    if (!manifest) {
      // No snapshot exists - start fresh
      state.generation = 0;
      state.lastSyncTime = clock.now();
      return;
    }

    // Download archive
    const archiveObj = await s3Get(manifest.archiveKey);
    if (!archiveObj) {
      // Archive missing - start fresh (orphan manifest)
      state.generation = 0;
      state.lastSyncTime = clock.now();
      return;
    }

    // Extract to workspace
    const tmpDir = await mkdtemp(join(tmpdir(), "omb-s3-restore-"));
    const archivePath = join(tmpDir, "restore.tar.gz");
    try {
      await writeFileAtomic(archivePath, archiveObj.body);
      await archiver.extractArchive(archivePath, workspace);
    } finally {
      try { await unlink(archivePath).catch(() => {}); } catch { /* ignore */ }
      try { await rmdir(tmpDir).catch(() => {}); } catch { /* ignore */ }
    }

    state.generation = manifest.generation;
    state.lastSyncTime = clock.now();
    manifestEtag = manifestEtagFromRead;
  }

  async function writeFileAtomic(path: string, data: Buffer): Promise<void> {
    const fd = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      await fd.writeFile(data);
      await fd.sync();
    } finally {
      await fd.close();
    }
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  return {
    async restore(): Promise<void> {
      if (restored) return;
      restored = true;
      try {
        await doRestore();
      } catch (err: unknown) {
        state.lastError = `Restore failed: ${safeErrorMessage(err)}`;
        throw err;
      }
    },

    startPeriodicSync(): void {
      if (periodicTimer || state.conflict || closed) return;
      const intervalMs = config.syncIntervalSeconds * 1000;
      const tick = () => {
        if (closed || state.conflict) return;
        doSync().catch(() => {});
        periodicTimer = timerFn(tick, intervalMs);
      };
      periodicTimer = timerFn(tick, intervalMs);
    },

    stopPeriodicSync(): void {
      if (periodicTimer) {
        periodicTimer.clear();
        periodicTimer = null;
      }
    },

    async sync(): Promise<void> {
      await doSync();
    },

    async finalSync(timeoutMs: number): Promise<void> {
      if (closed) return;
      closed = true;
      stopPeriodicSyncInternal();

      if (state.conflict) {
        await releaseLeaseInternal();
        return;
      }

      // Perform one final sync with timeout
      const syncPromise = doSync();
      const timeoutPromise = new Promise<void>((_, reject) => {
        const handle = setTimeout(() => reject(new Error("Final sync timed out")), timeoutMs);
        handle.unref();
      });

      try {
        await Promise.race([syncPromise, timeoutPromise]);
      } catch (err: unknown) {
        state.lastError = `Final sync failed: ${safeErrorMessage(err)}`;
      }

      await releaseLeaseInternal();
    },

    async releaseLease(): Promise<void> {
      await releaseLeaseInternal();
    },

    getState(): S3SnapshotState {
      return { ...state };
    },

    isConflict(): boolean {
      return state.conflict;
    },

    healthInfo(): Record<string, unknown> {
      return {
        s3Snapshot: {
          enabled: state.enabled,
          conflict: state.conflict,
          lastSyncTime: state.lastSyncTime,
          lastError: state.lastError,
          generation: state.generation,
        },
      };
    },

    capabilitiesAdditions(): Record<string, unknown> {
      return {
        s3Snapshot: {
          enabled: true,
          conflict: state.conflict,
          generation: state.generation,
        },
      };
    },
  };

  function stopPeriodicSyncInternal(): void {
    if (periodicTimer) {
      periodicTimer.clear();
      periodicTimer = null;
    }
  }
}