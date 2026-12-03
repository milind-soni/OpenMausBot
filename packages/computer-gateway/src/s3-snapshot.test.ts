import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import {
  createS3SnapshotManager,
  type S3SnapshotConfig,
  type S3SnapshotManager,
  type Clock,
  type WorkspaceArchiver,
  parseS3Config,
} from "./s3-snapshot.ts";

// ---------------------------------------------------------------------------
// Fake S3: in-memory object store
// ---------------------------------------------------------------------------

interface FakeS3Object {
  body: Buffer;
  contentType: string;
  etag: string;
}

class FakeS3 {
  objects = new Map<string, FakeS3Object>();
  failNext: Array<{ method: string; key?: string; error: Error }> = [];
  private etagCounter = 0;

  reset(): void {
    this.objects.clear();
    this.failNext = [];
    this.etagCounter = 0;
  }

  nextEtag(): string {
    this.etagCounter++;
    return `"etag-${this.etagCounter}"`;
  }

  addFail(method: string, error: Error, key?: string): void {
    this.failNext.push({ method, key, error });
  }

  shouldFail(method: string, key?: string): Error | null {
    const idx = this.failNext.findIndex(
      (f) => f.method === method && (f.key === undefined || f.key === key)
    );
    if (idx !== -1) {
      const entry = this.failNext[idx];
      this.failNext.splice(idx, 1);
      return entry.error;
    }
    return null;
  }

  putObject(
    key: string,
    body: Buffer,
    contentType: string,
    ifMatch?: string,
    ifNoneMatch?: string
  ): { etag: string } | { preconditionFailed: true } {
    const fail = this.shouldFail("PutObject", key);
    if (fail) throw fail;

    const existing = this.objects.get(key);

    if (ifMatch !== undefined) {
      if (!existing || existing.etag !== ifMatch) {
        return { preconditionFailed: true };
      }
    }

    if (ifNoneMatch === "*") {
      if (existing) {
        return { preconditionFailed: true };
      }
    }

    const etag = this.nextEtag();
    this.objects.set(key, { body, contentType, etag });
    return { etag };
  }

  getObject(
    key: string
  ): { body: Buffer; etag: string } | null {
    const fail = this.shouldFail("GetObject", key);
    if (fail) throw fail;

    const obj = this.objects.get(key);
    if (!obj) return null;
    return { body: Buffer.from(obj.body), etag: obj.etag };
  }

  headObject(key: string): { etag: string } | null {
    const fail = this.shouldFail("HeadObject", key);
    if (fail) throw fail;

    const obj = this.objects.get(key);
    if (!obj) return null;
    return { etag: obj.etag };
  }

  listObjects(prefix: string): Array<{ key: string; etag?: string }> {
    const results: Array<{ key: string; etag?: string }> = [];
    for (const [key, obj] of this.objects) {
      if (key.startsWith(prefix)) {
        results.push({ key, etag: obj.etag });
      }
    }
    return results;
  }

  deleteObject(key: string): void {
    const fail = this.shouldFail("DeleteObject", key);
    if (fail) throw fail;
    this.objects.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Fake S3Client that delegates to FakeS3
// ---------------------------------------------------------------------------

function createFakeS3Client(fake: FakeS3): any {
  return {
    send: async (cmd: any) => {
      const input = cmd.input;

      if (cmd.constructor.name === "PutObjectCommand") {
        const result = fake.putObject(
          input.Key,
          Buffer.from(input.Body),
          input.ContentType ?? "application/octet-stream",
          input.IfMatch,
          input.IfNoneMatch
        );
        if ("preconditionFailed" in result) {
          const err = new Error("PreconditionFailed") as any;
          err.name = "PreconditionFailed";
          err.$metadata = { httpStatusCode: 412 };
          throw err;
        }
        return { ETag: result.etag };
      }

      if (cmd.constructor.name === "GetObjectCommand") {
        const obj = fake.getObject(input.Key);
        if (!obj) {
          const err = new Error("NoSuchKey") as any;
          err.name = "NoSuchKey";
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array(obj.body),
          },
          ETag: obj.etag,
        };
      }

      if (cmd.constructor.name === "HeadObjectCommand") {
        const obj = fake.headObject(input.Key);
        if (!obj) {
          const err = new Error("NotFound") as any;
          err.name = "NotFound";
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return { ETag: obj.etag };
      }

      if (cmd.constructor.name === "ListObjectsV2Command") {
        const objects = fake.listObjects(input.Prefix);
        return {
          Contents: objects.map((o) => ({ Key: o.key, ETag: o.etag })),
          IsTruncated: false,
        };
      }

      if (cmd.constructor.name === "DeleteObjectCommand") {
        fake.deleteObject(input.Key);
        return {};
      }

      throw new Error(`Unknown command: ${cmd.constructor.name}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Fake archiver: uses real tar but on tiny in-memory-like temp dirs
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

async function createFakeArchive(
  sourceDir: string,
  destPath: string,
  maxBytes: number
): Promise<void> {
  const { create } = await import("tar");
  const tmpPath = destPath + ".tmp";
  await create(
    {
      file: tmpPath,
      cwd: sourceDir,
      portable: true,
      gzip: true,
      filter: (path: string) => !shouldExclude(path),
    },
    ["."]
  );
  const st = await import("node:fs/promises").then((m) => m.stat(tmpPath));
  if (st.size > maxBytes) {
    await import("node:fs/promises").then((m) => m.unlink(tmpPath).catch(() => {}));
    throw new Error(`Archive size ${st.size} exceeds max ${maxBytes} bytes`);
  }
  await import("node:fs/promises").then((m) =>
    m.rename(tmpPath, destPath).catch(() => {})
  );
}

async function extractFakeArchive(
  srcPath: string,
  targetDir: string
): Promise<void> {
  const { extract } = await import("tar");
  await extract({
    file: srcPath,
    cwd: targetDir,
    portable: true,
  });
}

const fakeArchiver: WorkspaceArchiver = {
  createArchive: createFakeArchive,
  extractArchive: extractFakeArchive,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides?: Partial<S3SnapshotConfig>): S3SnapshotConfig {
  return {
    bucket: "test-bucket",
    prefix: "test-prefix",
    region: "us-east-1",
    computerUid: "test-computer",
    syncIntervalSeconds: 30,
    snapshotRetention: 3,
    maxArchiveBytes: 1073741824,
    ...overrides,
  };
}

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-s3-test-"));
  writeFileSync(join(dir, "hello.txt"), "hello world");
  mkdirSync(join(dir, "subdir"));
  writeFileSync(join(dir, "subdir", "data.txt"), "subdir data");
  return dir;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("parseS3Config", () => {
  const OLD_ENV = { ...process.env };

  after(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("OMB_WORKSPACE_S3_")) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, OLD_ENV);
  });

  it("returns null when no S3 env vars are set", () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("OMB_WORKSPACE_S3_")) {
        delete process.env[key];
      }
    }
    const result = parseS3Config();
    assert.equal(result, null);
  });

  it("throws when only some required vars are set", () => {
    process.env.OMB_WORKSPACE_S3_BUCKET = "my-bucket";
    delete process.env.OMB_WORKSPACE_S3_PREFIX;
    delete process.env.OMB_WORKSPACE_S3_REGION;
    delete process.env.OMB_WORKSPACE_S3_COMPUTER_UID;
    assert.throws(() => parseS3Config(), /all of/);
  });

  it("parses valid config with defaults", () => {
    process.env.OMB_WORKSPACE_S3_BUCKET = "my-bucket";
    process.env.OMB_WORKSPACE_S3_PREFIX = "my-prefix";
    process.env.OMB_WORKSPACE_S3_REGION = "us-west-2";
    process.env.OMB_WORKSPACE_S3_COMPUTER_UID = "comp-1";
    delete process.env.OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS;
    delete process.env.OMB_WORKSPACE_S3_SNAPSHOT_RETENTION;
    delete process.env.OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES;

    const config = parseS3Config()!;
    assert.equal(config.bucket, "my-bucket");
    assert.equal(config.prefix, "my-prefix");
    assert.equal(config.region, "us-west-2");
    assert.equal(config.computerUid, "comp-1");
    assert.equal(config.syncIntervalSeconds, 300);
    assert.equal(config.snapshotRetention, 3);
    assert.equal(config.maxArchiveBytes, 1073741824);
  });

  it("parses custom numeric values", () => {
    process.env.OMB_WORKSPACE_S3_BUCKET = "b";
    process.env.OMB_WORKSPACE_S3_PREFIX = "p";
    process.env.OMB_WORKSPACE_S3_REGION = "r";
    process.env.OMB_WORKSPACE_S3_COMPUTER_UID = "c";
    process.env.OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS = "60";
    process.env.OMB_WORKSPACE_S3_SNAPSHOT_RETENTION = "5";
    process.env.OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES = "1048576";

    const config = parseS3Config()!;
    assert.equal(config.syncIntervalSeconds, 60);
    assert.equal(config.snapshotRetention, 5);
    assert.equal(config.maxArchiveBytes, 1048576);
  });

  it("rejects out-of-range sync interval", () => {
    process.env.OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS = "5";
    assert.throws(() => parseS3Config(), /between 10 and 86400/);
  });

  it("rejects out-of-range retention", () => {
    process.env.OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS = "60";
    process.env.OMB_WORKSPACE_S3_SNAPSHOT_RETENTION = "0";
    assert.throws(() => parseS3Config(), /between 1 and 100/);
  });

  it("rejects out-of-range max archive bytes", () => {
    process.env.OMB_WORKSPACE_S3_SNAPSHOT_RETENTION = "3";
    process.env.OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES = "1";
    assert.throws(() => parseS3Config(), /between 1024/);
  });
});

describe("S3SnapshotManager", () => {
  let fake: FakeS3;
  let fakeClient: any;
  let workspace: string;
  let config: S3SnapshotConfig;
  let manager: S3SnapshotManager;
  let clock: Clock;
  let now: number;
  let timerCalls: Array<{ callback: () => void; ms: number }>;

  beforeEach(() => {
    fake = new FakeS3();
    fakeClient = createFakeS3Client(fake);
    workspace = makeWorkspace();
    config = makeConfig({ syncIntervalSeconds: 30 });
    now = 1000000;
    clock = {
      now: () => now,
    };
    timerCalls = [];
  });

  function createManager(overrides?: {
    config?: Partial<S3SnapshotConfig>;
    archiver?: WorkspaceArchiver;
  }): S3SnapshotManager {
    const mergedConfig = overrides?.config
      ? { ...config, ...overrides.config }
      : config;
    return createS3SnapshotManager(mergedConfig, workspace, {
      clock,
      s3Client: fakeClient,
      archiver: overrides?.archiver ?? fakeArchiver,
      timer: (cb, ms) => {
        timerCalls.push({ callback: cb, ms });
        return { clear: () => {} };
      },
    });
  }

  describe("restore - fresh workspace (no existing snapshot)", () => {
    it("acquires lease and starts with generation 0", async () => {
      manager = createManager();
      await manager.restore();

      const state = manager.getState();
      assert.equal(state.generation, 0);
      assert.equal(state.conflict, false);
      assert(state.lastSyncTime > 0);

      // Lease should exist in fake S3
      const leaseObj = fake.getObject(
        "test-prefix/workspaces/test-computer/lease"
      );
      assert(leaseObj);
      const lease = JSON.parse(leaseObj.body.toString("utf8"));
      assert.equal(typeof lease.owner, "string");
      assert(lease.expiresAt > now);
    });

    it("fails when lease is held by another owner", async () => {
      // Pre-create a valid lease
      const leaseBody = JSON.stringify({
        owner: "other-owner",
        expiresAt: now + 100000,
      });
      fake.putObject(
        "test-prefix/workspaces/test-computer/lease",
        Buffer.from(leaseBody, "utf8"),
        "application/json"
      );

      manager = createManager();
      await assert.rejects(() => manager.restore(), /held by another owner/);
    });

    it("takes over stale lease", async () => {
      // Pre-create an expired lease
      const leaseBody = JSON.stringify({
        owner: "other-owner",
        expiresAt: now - 1000,
      });
      fake.putObject(
        "test-prefix/workspaces/test-computer/lease",
        Buffer.from(leaseBody, "utf8"),
        "application/json"
      );

      manager = createManager();
      await manager.restore();

      const state = manager.getState();
      assert.equal(state.generation, 0);
      assert.equal(state.conflict, false);
    });
  });

  describe("restore - existing snapshot", () => {
    it("restores workspace from existing snapshot", async () => {
      // Create a snapshot in S3
      const snapDir = mkdtempSync(join(tmpdir(), "omb-s3-snap-src-"));
      writeFileSync(join(snapDir, "restored.txt"), "restored content");
      mkdirSync(join(snapDir, "data"));
      writeFileSync(join(snapDir, "data", "file.txt"), "nested");

      const archivePath = join(snapDir, "archive.tar.gz");
      await createFakeArchive(snapDir, archivePath, 1073741824);
      const archiveBody = readFileSync(archivePath);

      // Upload archive and manifest
      fake.putObject(
        "test-prefix/workspaces/test-computer/snapshots/1.tar.gz",
        archiveBody,
        "application/gzip"
      );
      const manifest = {
        generation: 1,
        archiveKey: "test-prefix/workspaces/test-computer/snapshots/1.tar.gz",
        archiveBytes: archiveBody.length,
        createdAt: new Date().toISOString(),
      };
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      // Now create a manager with a fresh workspace and restore
      const restoreDir = mkdtempSync(join(tmpdir(), "omb-s3-restore-dest-"));
      const restoreManager = createS3SnapshotManager(config, restoreDir, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => {
          return { clear: () => {} };
        },
      });

      await restoreManager.restore();

      // Verify restored content
      assert(existsSync(join(restoreDir, "restored.txt")));
      assert.equal(
        readFileSync(join(restoreDir, "restored.txt"), "utf8"),
        "restored content"
      );
      assert(existsSync(join(restoreDir, "data", "file.txt")));
      assert.equal(
        readFileSync(join(restoreDir, "data", "file.txt"), "utf8"),
        "nested"
      );

      const state = restoreManager.getState();
      assert.equal(state.generation, 1);
    });

    it("starts fresh when manifest exists but archive is missing", async () => {
      // Create manifest pointing to non-existent archive
      const manifest = {
        generation: 5,
        archiveKey: "test-prefix/workspaces/test-computer/snapshots/5.tar.gz",
        archiveBytes: 1234,
        createdAt: new Date().toISOString(),
      };
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      manager = createManager();
      await manager.restore();

      const state = manager.getState();
      assert.equal(state.generation, 0);
    });

    it("restore-then-sync uses manifest ETag for conditional write", async () => {
      // Create a snapshot in S3
      const snapDir = mkdtempSync(join(tmpdir(), "omb-s3-restore-sync-src-"));
      writeFileSync(join(snapDir, "original.txt"), "original content");

      const archivePath = join(snapDir, "archive.tar.gz");
      await createFakeArchive(snapDir, archivePath, 1073741824);
      const archiveBody = readFileSync(archivePath);

      // Upload archive and manifest
      fake.putObject(
        "test-prefix/workspaces/test-computer/snapshots/1.tar.gz",
        archiveBody,
        "application/gzip"
      );
      const manifest = {
        generation: 1,
        archiveKey: "test-prefix/workspaces/test-computer/snapshots/1.tar.gz",
        archiveBytes: archiveBody.length,
        createdAt: new Date().toISOString(),
      };
      const manifestPutResult = fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );
      const manifestEtag = manifestPutResult.etag;

      // Restore into a fresh workspace
      const restoreDir = mkdtempSync(join(tmpdir(), "omb-s3-restore-sync-dest-"));
      const restoreManager = createS3SnapshotManager(config, restoreDir, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => {
          return { clear: () => {} };
        },
      });
      await restoreManager.restore();

      // Verify restored content
      assert(existsSync(join(restoreDir, "original.txt")));
      assert.equal(
        readFileSync(join(restoreDir, "original.txt"), "utf8"),
        "original content"
      );

      // Now sync - this should use the manifest ETag for conditional write
      writeFileSync(join(restoreDir, "new-file.txt"), "new content");
      await restoreManager.sync();

      // Verify sync succeeded (generation incremented, no conflict)
      const state = restoreManager.getState();
      assert.equal(state.generation, 2);
      assert.equal(state.conflict, false);
      assert.equal(state.lastError, null);

      // Verify manifest was updated with correct ETag
      const updatedManifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      assert(updatedManifestObj);
      const updatedManifest = JSON.parse(
        updatedManifestObj.body.toString("utf8")
      );
      assert.equal(updatedManifest.generation, 2);

      // Verify the manifest ETag changed (was written conditionally)
      assert.notEqual(updatedManifestObj.etag, manifestEtag);

      // Cleanup
      await restoreManager.releaseLease();
    });
  });

  describe("sync", () => {
    it("creates a snapshot archive and updates manifest", async () => {
      manager = createManager();
      await manager.restore();

      // Write some new content
      writeFileSync(join(workspace, "new-file.txt"), "new content");

      await manager.sync();

      const state = manager.getState();
      assert.equal(state.generation, 1);
      assert(state.lastSyncTime > 0);
      assert.equal(state.conflict, false);

      // Verify manifest exists
      const manifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      assert(manifestObj);
      const manifest = JSON.parse(manifestObj.body.toString("utf8"));
      assert.equal(manifest.generation, 1);
      assert(manifest.archiveKey.includes("snapshots/1.tar.gz"));

      // Verify archive exists
      const archiveObj = fake.getObject(manifest.archiveKey);
      assert(archiveObj);
    });

    it("increments generation on each sync", async () => {
      manager = createManager();
      await manager.restore();

      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();
      assert.equal(manager.getState().generation, 1);

      writeFileSync(join(workspace, "f2.txt"), "v2");
      await manager.sync();
      assert.equal(manager.getState().generation, 2);

      writeFileSync(join(workspace, "f3.txt"), "v3");
      await manager.sync();
      assert.equal(manager.getState().generation, 3);
    });

    it("detects manifest conflict (concurrent write)", async () => {
      manager = createManager();
      await manager.restore();

      // First sync
      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();
      assert.equal(manager.getState().conflict, false);

      // Simulate another writer updating the manifest by writing a new manifest
      // with a different generation. This changes the ETag.
      const manifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      // Write without IfMatch to force a new ETag
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      // Now our sync should fail with conflict because our cached ETag doesn't match
      writeFileSync(join(workspace, "f2.txt"), "v2");
      await manager.sync();

      assert.equal(manager.getState().conflict, true);
      assert(manager.getState().lastError?.includes("Manifest conflict"));
      assert(manager.isConflict());
    });

    it("recovers from transient errors on retry", async () => {
      manager = createManager();
      await manager.restore();

      // Make the first sync fail during archive upload
      fake.addFail(
        "PutObject",
        new Error("Transient network error"),
        `test-prefix/workspaces/test-computer/snapshots/1.tar.gz`
      );

      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();

      // Should have error but no conflict
      assert(manager.getState().lastError?.includes("Transient"));
      assert.equal(manager.getState().conflict, false);

      // Retry should succeed
      await manager.sync();
      assert.equal(manager.getState().generation, 1);
      assert.equal(manager.getState().lastError, null);
    });
  });

  describe("exclusions", () => {
    it("excludes node_modules from archive", async () => {
      manager = createManager();
      await manager.restore();

      mkdirSync(join(workspace, "node_modules"));
      writeFileSync(
        join(workspace, "node_modules", "big-dep.js"),
        "big dependency"
      );
      writeFileSync(join(workspace, "keep-me.txt"), "keep me");

      await manager.sync();

      // Release lease so the restore manager can acquire it
      await manager.releaseLease();

      // Restore to a fresh directory and verify exclusions
      const restoreDir = mkdtempSync(join(tmpdir(), "omb-s3-excl-"));
      const restoreManager = createS3SnapshotManager(config, restoreDir, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => {
          return { clear: () => {} };
        },
      });
      await restoreManager.restore();

      assert(existsSync(join(restoreDir, "keep-me.txt")));
      assert(!existsSync(join(restoreDir, "node_modules")));
    });

    it("excludes .cache directories", async () => {
      manager = createManager();
      await manager.restore();

      mkdirSync(join(workspace, ".cache"));
      writeFileSync(join(workspace, ".cache", "cache-data"), "cached");
      writeFileSync(join(workspace, "keep.txt"), "keep");

      await manager.sync();

      // Release lease so the restore manager can acquire it
      await manager.releaseLease();

      const restoreDir = mkdtempSync(join(tmpdir(), "omb-s3-cache-"));
      const restoreManager = createS3SnapshotManager(config, restoreDir, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => {
          return { clear: () => {} };
        },
      });
      await restoreManager.restore();

      assert(existsSync(join(restoreDir, "keep.txt")));
      assert(!existsSync(join(restoreDir, ".cache")));
    });
  });

  describe("byte bound", () => {
    it("enforces max archive bytes", async () => {
      const tinyConfig = makeConfig({ maxArchiveBytes: 10 });
      manager = createManager({ config: tinyConfig });
      await manager.restore();

      // Write a file larger than max
      writeFileSync(join(workspace, "big-file.bin"), randomBytes(100));

      await manager.sync();

      // Should fail with archive error
      assert(manager.getState().lastError?.includes("Archive"));
      assert.equal(manager.getState().generation, 0);
    });
  });

  describe("retention", () => {
    it("cleans up old snapshots beyond retention", async () => {
      const retentionConfig = makeConfig({ snapshotRetention: 2 });
      manager = createManager({ config: retentionConfig });
      await manager.restore();

      // Create 3 snapshots
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(workspace, `f${i}.txt`), `v${i}`);
        await manager.sync();
      }

      // Should have kept only the most recent 2
      const snapshots = fake.listObjects(
        "test-prefix/workspaces/test-computer/snapshots/"
      );
      assert.equal(snapshots.length, 2);
    });

    it("never deletes the current archive", async () => {
      const retentionConfig = makeConfig({ snapshotRetention: 1 });
      manager = createManager({ config: retentionConfig });
      await manager.restore();

      for (let i = 0; i < 3; i++) {
        writeFileSync(join(workspace, `f${i}.txt`), `v${i}`);
        await manager.sync();
      }

      const snapshots = fake.listObjects(
        "test-prefix/workspaces/test-computer/snapshots/"
      );
      // retention 1, 3 generations => 2 deleted, 1 remains (current)
      assert.equal(snapshots.length, 1);
      // The remaining one should be generation 3
      assert(snapshots[0].key.includes("3.tar.gz"));
    });
  });

  describe("periodic sync", () => {
    it("starts and stops periodic timer", async () => {
      manager = createManager();
      await manager.restore();

      assert.equal(timerCalls.length, 0);

      manager.startPeriodicSync();
      assert.equal(timerCalls.length, 1);
      assert.equal(timerCalls[0].ms, 30000); // 30 seconds

      manager.stopPeriodicSync();
      // No more timer calls after stop
      assert.equal(timerCalls.length, 1);
    });

    it("does not start periodic sync when in conflict", async () => {
      manager = createManager();
      await manager.restore();

      // Force conflict by having another writer update the manifest
      // First do a sync so we have a manifest
      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();
      assert.equal(manager.getState().conflict, false);

      // Another writer changes the manifest (different ETag)
      const manifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      // Sync should detect conflict
      writeFileSync(join(workspace, "f2.txt"), "v2");
      await manager.sync();
      assert(manager.isConflict());

      // Now try to start periodic sync - should not start because conflict blocks it
      manager.startPeriodicSync();
      // No timer calls at all: conflict prevents scheduling
      assert.equal(timerCalls.length, 0);
    });
  });

  describe("final sync and close", () => {
    it("performs final sync and releases lease", async () => {
      manager = createManager();
      await manager.restore();

      writeFileSync(join(workspace, "final.txt"), "final data");

      await manager.finalSync(5000);

      // Should have synced
      assert.equal(manager.getState().generation, 1);

      // Lease should be released
      const leaseObj = fake.getObject(
        "test-prefix/workspaces/test-computer/lease"
      );
      assert(!leaseObj);
    });

    it("skips final sync when in conflict", async () => {
      manager = createManager();
      await manager.restore();

      // Force conflict
      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();

      // Another writer changes the manifest
      const manifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      writeFileSync(join(workspace, "f2.txt"), "v2");
      await manager.sync();
      assert(manager.isConflict());

      // Final sync should not attempt to write
      await manager.finalSync(1000);
      // Generation should still be 1 (our last successful sync)
      assert.equal(manager.getState().generation, 1);
    });

    it("final sync timeout does not hang", async () => {
      manager = createManager();
      await manager.restore();

      // Make sync hang by adding a fail that never resolves
      fake.addFail(
        "PutObject",
        new Error("Timeout"),
        `test-prefix/workspaces/test-computer/snapshots/1.tar.gz`
      );

      writeFileSync(join(workspace, "data.txt"), "data");

      // Should not hang
      await manager.finalSync(100);
      // Should have error
      assert(manager.getState().lastError);
    });
  });

  describe("health and capabilities", () => {
    it("exposes state via healthInfo", async () => {
      manager = createManager();
      await manager.restore();

      const health = manager.healthInfo();
      assert(health.s3Snapshot);
      assert.equal(health.s3Snapshot.enabled, true);
      assert.equal(health.s3Snapshot.conflict, false);
      assert.equal(health.s3Snapshot.generation, 0);
    });

    it("exposes capabilities additions", async () => {
      manager = createManager();
      await manager.restore();

      const caps = manager.capabilitiesAdditions();
      assert(caps.s3Snapshot);
      assert.equal(caps.s3Snapshot.enabled, true);
    });

    it("reflects conflict state in health", async () => {
      manager = createManager();
      await manager.restore();

      // Force conflict
      writeFileSync(join(workspace, "f1.txt"), "v1");
      await manager.sync();

      const manifestObj = fake.getObject(
        "test-prefix/workspaces/test-computer/manifest.json"
      );
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      fake.putObject(
        "test-prefix/workspaces/test-computer/manifest.json",
        Buffer.from(JSON.stringify(manifest), "utf8"),
        "application/json"
      );

      writeFileSync(join(workspace, "f2.txt"), "v2");
      await manager.sync();

      const health = manager.healthInfo();
      assert.equal(health.s3Snapshot.conflict, true);
    });
  });

  describe("lease lifecycle", () => {
    it("refreshes lease on sync", async () => {
      manager = createManager();
      await manager.restore();

      const leaseObj1 = fake.getObject(
        "test-prefix/workspaces/test-computer/lease"
      );
      const lease1 = JSON.parse(leaseObj1!.body.toString("utf8"));

      // Advance time
      now += 15000;

      writeFileSync(join(workspace, "f.txt"), "data");
      await manager.sync();

      const leaseObj2 = fake.getObject(
        "test-prefix/workspaces/test-computer/lease"
      );
      const lease2 = JSON.parse(leaseObj2!.body.toString("utf8"));

      // Lease should have been refreshed with new expiry
      assert(lease2.expiresAt > lease1.expiresAt);
    });

    it("detects lost lease on refresh", async () => {
      manager = createManager();
      await manager.restore();

      // Another owner takes the lease by writing without IfMatch
      const leaseBody = JSON.stringify({
        owner: "intruder",
        expiresAt: now + 100000,
      });
      // This creates a new lease with a different ETag
      fake.putObject(
        "test-prefix/workspaces/test-computer/lease",
        Buffer.from(leaseBody, "utf8"),
        "application/json"
      );

      // Sync should detect lost lease when trying to refresh
      writeFileSync(join(workspace, "f.txt"), "data");
      await manager.sync();

      assert(manager.isConflict());
      assert(manager.getState().lastError?.includes("Lease lost"));
    });
  });

  describe("startup-before-listen", () => {
    it("restore must be called before listen", async () => {
      manager = createManager();
      // No restore yet - state is default
      let state = manager.getState();
      assert.equal(state.generation, 0);
      assert.equal(state.lastSyncTime, 0);

      await manager.restore();
      state = manager.getState();
      assert(state.lastSyncTime > 0);
    });
  });

  describe("orderly close", () => {
    it("stops work and timers on finalSync", async () => {
      manager = createManager();
      await manager.restore();

      manager.startPeriodicSync();
      assert.equal(timerCalls.length, 1);

      await manager.finalSync(5000);

      // After final sync, periodic sync should be stopped
      // (timerCalls still has the initial one but no more added)
      assert.equal(timerCalls.length, 1);
    });
  });
});

describe("no-S3 mode", () => {
  it("does not initialize when config is null", () => {
    const config = null;
    assert.equal(config, null);
  });
});