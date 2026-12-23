// End-to-end tests for chunked, batched, background, resumable and interruptible V2 workspace backups.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceBackupExportStatus, WorkspaceBackupPreviewStatus } from "../shared/workspace-backup.ts";
import { createWorkspaceBackupRoutes } from "./workspace-backup-http.ts";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, stageWorkspaceBackup } from "./workspace-backup.ts";
import { passwordKey } from "./workspace-backup-common.ts";
import { forEachStagedV2Entry, validateV2Index } from "./workspace-backup-restore-v2.ts";
import { JOB_SCHEMA_SQL } from "./workspace-backup-job-store.ts";
import { planBulkChunks } from "./workspace-backup-scanner.ts";
import {
  CHUNK_FLAG_CORE, CHUNK_FRAME_OVERHEAD, decryptV2ChunkFromFd, encodeV2Footer, encodeV2Header,
  extractAuthenticatedV2ChunkTar, HEADER_V2_BYTES, isV2BackupFile, MAX_V2_CHUNK_MANIFEST_BYTES,
  writeV2DataChunk, writeV2IndexChunk, type V2Index,
} from "./workspace-backup-v2-format.ts";

const PASSWORD = "correct horse battery staple";
const TIMEOUT_MS = 180_000;

interface ServerHandle {
  dataDir: string;
  url: string;
  maintenance: WorkspaceBackupMaintenance;
  routes: ReturnType<typeof createWorkspaceBackupRoutes>;
  close: () => Promise<void>;
}

const handles: ServerHandle[] = [];
const dirs: string[] = [];

async function startServer(
  dataDir: string,
  extra: Partial<Parameters<typeof createWorkspaceBackupRoutes>[0]> = {},
): Promise<ServerHandle> {
  const maintenance = new WorkspaceBackupMaintenance();
  const routes = createWorkspaceBackupRoutes({
    dataDir,
    appVersion: "0.1.213",
    restored: {},
    readBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    },
    authorized: () => true,
    status: () => ({ busy: maintenance.active, pendingRestore: maintenance.pendingRestore }),
    exclusive: (work, keepLocked) => maintenance.run(work, { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} }, keepLocked),
    ...extra,
  });
  const server: Server = createServer(async (req, res) => {
    // Prevent undici from reusing an idle keep-alive socket after long synchronous NTFS restore calls on Windows.
    res.setHeader("connection", "close");
    const path = new URL(req.url!, "http://localhost").pathname;
    if (!await routes(req, res, path, { kind: "local", scopes: ["admin", "client"] } as never)) {
      res.writeHead(404);
      res.end();
    }
  });
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not listen");
  const handle: ServerHandle = {
    dataDir,
    url: `http://127.0.0.1:${address.port}`,
    maintenance,
    routes,
    close: async () => {
      await routes.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  handles.push(handle);
  return handle;
}

function makeTempDir(prefix = "omb-v2-backup-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seedCore(dir: string): void {
  writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "bot-1", threadId: "t-1", tasks: [{ threadId: "t-1" }] }]));
  writeFileSync(join(dir, "groups.json"), JSON.stringify([]));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ language: "zh", apiKey: "secret-must-not-export" }));
  const db = new DatabaseSync(join(dir, "messages.db"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(thread_id TEXT, id TEXT, text TEXT, json TEXT, PRIMARY KEY(thread_id,id)); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);");
  const msg = { id: "m-1", role: "user", kind: "text", at: 1000, text: "hello v2 backup" };
  db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?)").run("t-1", "m-1", msg.text, JSON.stringify(msg));
  db.prepare("INSERT INTO thread_state VALUES (?, ?)").run("t-1", "m-1");
  db.close();
}

const postJson = (url: string, path: string, body: unknown = {}) =>
  fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function waitForTerminal(url: string, path: string): Promise<WorkspaceBackupExportStatus> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const res = await fetch(`${url}${path}`);
    const body = await res.json() as WorkspaceBackupExportStatus;
    if (body.state !== "running") return body;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}: ${JSON.stringify(body)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("resumable chunked V2 workspace backups", () => {
  it("keeps a core-only job on the scoped writer when resumable exports are enabled", async () => {
    const source = makeTempDir("omb-core-only-");
    seedCore(source);
    const srv = await startServer(source, { chunkMaxEntries: 400 });
    const path = '/api/workspace-backup/export-jobs/' + randomUUID();
    expect((await postJson(srv.url, path, { password: PASSWORD, coreOnly: true })).status).toBe(202);
    const result = await waitForTerminal(srv.url, path);
    if (result.state !== "ready") throw new Error(JSON.stringify(result));
    expect(result.archiveFormat).not.toBe(2);
    expect(result.expiresInMs).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("expiresAt");
    const response = await fetch(srv.url + '/api/workspace-backup/download/' + result.id);
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }, TIMEOUT_MS);

  it("exports, downloads via virtual Range stream, and restores multi-chunk backups with PAX Unicode paths and cache exclusions", async () => {
    const sourceDir = makeTempDir("omb-v2-chunked-src-");
    const targetDir = makeTempDir("omb-v2-chunked-dst-");
    seedCore(sourceDir);

    // 50 parent dirs x 50 child dirs = 2,500+ directory entries across multiple chunks + real files (PAX & Unicode)
    const bulk = join(sourceDir, "workspaces", "bot-1", "many");
    mkdirSync(bulk, { recursive: true });
    for (let i = 0; i < 50; i++) {
      const p = join(bulk, `p${String(i).padStart(3, "0")}`);
      mkdirSync(p);
      for (let j = 0; j < 50; j++) mkdirSync(join(p, `d${String(j).padStart(3, "0")}`));
    }
    const longDir = join(sourceDir, "task-workspaces", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "deep-nested-project-folder-name-exceeding-ustar-100-byte-header-limit");
    mkdirSync(longDir, { recursive: true });
    writeFileSync(join(longDir, "中文笔记-🚀.txt"), "Unicode PAX payload ✓");
    // Disposable nested caches and pnpm stores must be skipped automatically.
    mkdirSync(join(sourceDir, "workspaces", "bot-1", ".cache"), { recursive: true });
    writeFileSync(join(sourceDir, "workspaces", "bot-1", ".cache", "drop.bin"), "ignored");
    mkdirSync(join(sourceDir, "task-workspaces", "bot-1", "t-1", ".pnpm-store", "v3"), { recursive: true });
    writeFileSync(join(sourceDir, "task-workspaces", "bot-1", "t-1", ".pnpm-store", "v3", "pkg.bin"), "ignored");
    mkdirSync(join(sourceDir, "vm-homes", "vm1", ".cache"), { recursive: true });
    writeFileSync(join(sourceDir, "vm-homes", "vm1", ".cache", "trash.bin"), "ignored");

    const srv = await startServer(sourceDir, { chunkMaxEntries: 400 });
    const reqId = randomUUID();
    const jobPath = `/api/workspace-backup/export-jobs/${reqId}`;
    expect((await postJson(srv.url, jobPath, { password: PASSWORD })).status).toBe(202);
    const done = await waitForTerminal(srv.url, jobPath);
    if (done.state !== "ready") throw new Error(JSON.stringify(done));
    expect(done.archiveFormat).toBe(2);
    expect(done.summary!.directories).toBeGreaterThan(2_500);
    expect(srv.maintenance.active).toBe(false);

    // Download via virtual stream and verify HTTP Range matches full bytes.
    const downloadUrl = `${srv.url}/api/workspace-backup/download/${done.id}`;
    const fullRes = await fetch(downloadUrl);
    expect(fullRes.status).toBe(200);
    const archiveBytes = Buffer.from(await fullRes.arrayBuffer());
    const cut = Math.floor(archiveBytes.length / 2);
    const rangeRes = await fetch(downloadUrl, { headers: { range: `bytes=${cut}-`, "if-range": fullRes.headers.get("etag")! } });
    expect(rangeRes.status).toBe(206);
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(archiveBytes.subarray(cut))).toBe(true);

    const archiveFile = join(makeTempDir("omb-v2-archive-"), "chunked.ombbackup");
    writeFileSync(archiveFile, archiveBytes);
    expect(isV2BackupFile(archiveFile)).toBe(true);
    expect(archiveBytes.includes(Buffer.from("secret-must-not-export"))).toBe(false);

    const staged = await stageWorkspaceBackup(targetDir, archiveFile, { password: PASSWORD, currentAppVersion: "0.1.213" });
    expect(staged.summary.directories).toBe(done.summary!.directories);
    expect(staged.summary.messages).toBe(1);
    commitPendingWorkspaceRestore(targetDir, staged.id);
    const applied = applyPendingWorkspaceRestore(targetDir);
    expect(applied.restored).toBe(true);
    expect(readFileSync(join(targetDir, "task-workspaces", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "deep-nested-project-folder-name-exceeding-ustar-100-byte-header-limit", "中文笔记-🚀.txt"), "utf8")).toBe("Unicode PAX payload ✓");
    expect(existsSync(join(targetDir, "workspaces", "bot-1", ".cache"))).toBe(false);
    expect(existsSync(join(targetDir, "task-workspaces", "bot-1", "t-1", ".pnpm-store"))).toBe(false);
    expect(existsSync(join(targetDir, "vm-homes", "vm1", ".cache"))).toBe(false);

    // strictQuiesce exports must keep Chunk #0 encrypted with the real key (not zeroed before exclusive callback runs).
    const strictReq = randomUUID();
    const strictPath = `/api/workspace-backup/export-jobs/${strictReq}`;
    expect((await postJson(srv.url, strictPath, { password: PASSWORD, strictQuiesce: true })).status).toBe(202);
    const strictDone = await waitForTerminal(srv.url, strictPath);
    if (strictDone.state !== "ready") throw new Error(JSON.stringify(strictDone));
    const strictBytes = Buffer.from(await (await fetch(`${srv.url}/api/workspace-backup/download/${strictDone.id}`)).arrayBuffer());
    const strictArc = join(makeTempDir("omb-v2-strict-"), "strict.ombbackup");
    writeFileSync(strictArc, strictBytes);
    const strictStaged = await stageWorkspaceBackup(makeTempDir("omb-v2-strict-dst-"), strictArc, { password: PASSWORD });
    expect(strictStaged.summary.messages).toBe(1);
  }, TIMEOUT_MS);

  it("partitions and validates >100,000 entries (>16 MiB total metadata) across bounded V2 chunks on every platform", () => {
    const dbDir = makeTempDir("omb-v2-plan-105k-");
    const db = new DatabaseSync(join(dbDir, "state.db"));
    try {
      db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
      db.exec(JOB_SCHEMA_SQL);
      db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, cipher_bytes, cipher_sha256, file_name, committed_at) VALUES (0, 'core', 'committed', 4, 4, 0, 1024, 2048, ?, '000000.ombpart', ?)")
        .run("a".repeat(64), Date.now());
      const insert = db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index, special_kind) VALUES (?, ?, '', 'directory', 0, 448, NULL, NULL)");
      db.exec("BEGIN");
      const longSeg = "a".repeat(120);
      for (let i = 0; i < 105_000; i++) {
        const rel = `workspaces/bot-1/${longSeg}/d-${String(i).padStart(6, "0")}`;
        insert.run(rel, rel.toLowerCase());
      }
      db.exec("COMMIT");
      const plan = planBulkChunks(db, 5_000, 128 * 1024 ** 2);
      expect(plan.totalEntries).toBe(105_004);
      expect(plan.totalChunks).toBe(22);
      const chunks = db.prepare("SELECT chunk_index, kind, entries_count, files_count, dirs_count, plain_bytes FROM chunks ORDER BY chunk_index").all() as Array<{
        chunk_index: number; kind: "core" | "bulk"; entries_count: number; files_count: number; dirs_count: number; plain_bytes: number;
      }>;
      const index = validateV2Index({
        format: "openmaus.workspace-backup",
        archiveVersion: 2,
        summary: {
          format: "openmaus.workspace-backup",
          version: 1,
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          appVersion: "0.1.213",
          files: 4,
          directories: 105_000,
          bytes: 1024,
          bots: 1,
          groups: 0,
          threads: 1,
          messages: 1,
          exclusions: [],
          warnings: [],
        },
        sourceDataDir: dbDir,
        clientState: {},
        chunks: chunks.map((c) => ({
          index: c.chunk_index,
          kind: c.kind,
          entries: c.entries_count,
          files: c.files_count,
          directories: c.dirs_count,
          plainBytes: c.plain_bytes,
          cipherBytes: 2048,
          cipherSha256: "b".repeat(64),
        })),
      });
      expect(index.chunks).toHaveLength(22);
    } finally {
      db.close();
    }
  });

  // Real-FS 102,500-directory export + download + stage round-trip; skipped on Windows where creating/deleting 200k+ NTFS directories exceeds CI runner timeouts.
  it.skipIf(process.platform === "win32")("exports and stages >100,000 real filesystem entries without hitting entry or 16 MiB manifest limits", async () => {
    const sourceDir = makeTempDir("omb-v2-100k-src-");
    const targetDir = makeTempDir("omb-v2-100k-dst-");
    seedCore(sourceDir);

    const bulk = join(sourceDir, "workspaces", "bot-1", "many");
    mkdirSync(bulk, { recursive: true });
    for (let i = 0; i < 205; i++) {
      const p = join(bulk, `p${String(i).padStart(3, "0")}`);
      mkdirSync(p);
      for (let j = 0; j < 500; j++) mkdirSync(join(p, `d${String(j).padStart(3, "0")}`));
    }

    const srv = await startServer(sourceDir, { chunkMaxEntries: 10_000 });
    const reqId = randomUUID();
    const jobPath = `/api/workspace-backup/export-jobs/${reqId}`;
    expect((await postJson(srv.url, jobPath, { password: PASSWORD })).status).toBe(202);
    const done = await waitForTerminal(srv.url, jobPath);
    if (done.state !== "ready") throw new Error(JSON.stringify(done));
    expect(done.archiveFormat).toBe(2);
    expect(done.summary!.directories).toBeGreaterThan(102_500);

    const archiveBytes = Buffer.from(await (await fetch(`${srv.url}/api/workspace-backup/download/${done.id}`)).arrayBuffer());
    const archiveFile = join(makeTempDir("omb-v2-100k-arc-"), "large.ombbackup");
    writeFileSync(archiveFile, archiveBytes);
    const staged = await stageWorkspaceBackup(targetDir, archiveFile, { password: PASSWORD, currentAppVersion: "0.1.213" });
    expect(staged.summary.directories).toBe(done.summary!.directories);
  }, TIMEOUT_MS);

  it("supports pause, in-process resume, restart recovery with password re-verification, and zero password on disk", async () => {
    const sourceDir = makeTempDir("omb-v2-resume-src-");
    const targetDir = makeTempDir("omb-v2-resume-dst-");
    seedCore(sourceDir);
    const docsDir = join(sourceDir, "workspaces", "bot-1", "docs");
    mkdirSync(docsDir, { recursive: true });
    for (let i = 0; i < 600; i++) {
      writeFileSync(join(docsDir, `doc-${String(i).padStart(4, "0")}.txt`), `payload-${i}-`.repeat(200));
    }

    // Tiny chunks (20 entries per chunk -> ~30 chunks) so we can deterministically pause mid-flight.
    const srv1 = await startServer(sourceDir, { chunkMaxEntries: 20 });
    const reqId = randomUUID();
    const jobPath = `/api/workspace-backup/export-jobs/${reqId}`;
    expect((await postJson(srv1.url, jobPath, { password: PASSWORD })).status).toBe(202);

    // Pause immediately; whether during scanning or packing, it must settle to paused with zero errors.
    const pauseRes = await postJson(srv1.url, `${jobPath}/pause`);
    expect(pauseRes.status).toBe(200);
    const paused = await pauseRes.json() as WorkspaceBackupExportStatus;
    expect(["paused", "ready"]).toContain(paused.state);

    // Verify password never appears anywhere inside .backups/jobs/ on disk.
    const jobsRoot = join(sourceDir, ".backups", "jobs");
    const [jobFolder] = readdirSync(jobsRoot);
    const stateDbBytes = readFileSync(join(jobsRoot, jobFolder!, "state.db"));
    expect(stateDbBytes.includes(Buffer.from(PASSWORD))).toBe(false);

    // If paused, test in-process resume (no password needed), then simulate server restart!
    if (paused.state === "paused") {
      expect(paused.pauseReason).toBe("user");
      // Automatic recovery resume must never override an explicit user pause.
      const autoDenied = await postJson(srv1.url, `${jobPath}/resume`, { automatic: true });
      expect(autoDenied.status).toBe(409);
      expect(await autoDenied.json()).toMatchObject({ code: "user-paused", pauseReason: "user" });
      expect((await (await fetch(`${srv1.url}${jobPath}`)).json() as WorkspaceBackupExportStatus).state).toBe("paused");
      expect((await postJson(srv1.url, `${jobPath}/resume`, {})).status).toBe(202);
      // Shut down server mid-job to simulate crash/restart!
      await srv1.close();
      handles.pop();

      const srv2 = await startServer(sourceDir, { chunkMaxEntries: 20 });
      const statusAfterRestart = await (await fetch(`${srv2.url}/api/workspace-backup/status`)).json() as {
        activeExport?: { requestId: string; status: WorkspaceBackupExportStatus };
      };
      expect(statusAfterRestart.activeExport?.requestId).toBe(reqId);
      const recoveredState = statusAfterRestart.activeExport?.status.state;
      expect(["paused_needs_key", "ready"]).toContain(recoveredState);

      if (recoveredState === "paused_needs_key") {
        expect(statusAfterRestart.activeExport?.status.state === "paused_needs_key" && statusAfterRestart.activeExport.status.pauseReason).toBe("interrupted");
        // Missing password and wrong password must be rejected without losing progress.
        expect((await postJson(srv2.url, `${jobPath}/resume`, {})).status).toBe(400);
        const wrong = await postJson(srv2.url, `${jobPath}/resume`, { password: "wrong backup password 123" });
        expect(wrong.status).toBe(400);
        expect((await wrong.json() as { error: string }).error).toMatch(/does not match/i);

        // Interruption pause accepts automatic resume with the verified password.
        expect((await postJson(srv2.url, `${jobPath}/resume`, { password: PASSWORD, automatic: true })).status).toBe(202);
      }
      const finished = await waitForTerminal(srv2.url, jobPath);
      if (finished.state !== "ready") throw new Error(JSON.stringify(finished));

      // Ready export also survives another restart!
      await srv2.close();
      handles.pop();
      const srv3 = await startServer(sourceDir, { chunkMaxEntries: 20 });
      const downloadRes = await fetch(`${srv3.url}/api/workspace-backup/download/${finished.id}`);
      expect(downloadRes.status).toBe(200);
      const archiveFile = join(makeTempDir("omb-v2-resumed-arc-"), "resumed.ombbackup");
      writeFileSync(archiveFile, Buffer.from(await downloadRes.arrayBuffer()));

      const staged = await stageWorkspaceBackup(targetDir, archiveFile, { password: PASSWORD });
      expect(staged.summary.files).toBe(604); // 600 docs + bots.json + groups.json + config.json + messages.db
      commitPendingWorkspaceRestore(targetDir, staged.id);
      expect(applyPendingWorkspaceRestore(targetDir).restored).toBe(true);
      expect(readFileSync(join(targetDir, "workspaces", "bot-1", "docs", "doc-0599.txt"), "utf8")).toBe("payload-599-".repeat(200));
    }
  }, TIMEOUT_MS);

  it("supports instant cancel cleaning all job files and restart-resumable chunked uploads", async () => {
    const sourceDir = makeTempDir("omb-v2-cancel-src-");
    seedCore(sourceDir);
    const docsDir = join(sourceDir, "workspaces", "bot-1", "docs");
    mkdirSync(docsDir, { recursive: true });
    for (let i = 0; i < 400; i++) writeFileSync(join(docsDir, `f-${i}.txt`), `data-${i}`.repeat(100));

    const srv1 = await startServer(sourceDir, { chunkMaxEntries: 100 });
    const reqId = randomUUID();
    const jobPath = `/api/workspace-backup/export-jobs/${reqId}`;
    expect((await postJson(srv1.url, jobPath, { password: PASSWORD })).status).toBe(202);
    const delRes = await fetch(`${srv1.url}${jobPath}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ state: "cancelled" });
    expect((await fetch(`${srv1.url}${jobPath}`)).status).toBe(404);
    const jobsDir = join(sourceDir, ".backups", "jobs");
    expect(existsSync(jobsDir) ? readdirSync(jobsDir) : []).toEqual([]);

    // Now finish one clean export and test upload resuming across server restart.
    const req2 = randomUUID();
    expect((await postJson(srv1.url, `/api/workspace-backup/export-jobs/${req2}`, { password: PASSWORD })).status).toBe(202);
    const ready = await waitForTerminal(srv1.url, `/api/workspace-backup/export-jobs/${req2}`);
    if (ready.state !== "ready") throw new Error(JSON.stringify(ready));
    const archiveBytes = Buffer.from(await (await fetch(`${srv1.url}/api/workspace-backup/download/${ready.id}`)).arrayBuffer());

    const dstDir = makeTempDir("omb-v2-upload-resume-");
    const dst1 = await startServer(dstDir);
    const uploadId = randomUUID();
    const half = Math.floor(archiveBytes.length / 2);
    const p1 = await fetch(`${dst1.url}/api/workspace-backup/uploads/${uploadId}?offset=0&total=${archiveBytes.length}`, {
      method: "PUT", headers: { "content-type": "application/octet-stream" }, body: archiveBytes.subarray(0, half),
    });
    expect(p1.status).toBe(200);
    expect(await p1.json()).toEqual({ id: uploadId, received: half, total: archiveBytes.length, complete: false });

    // Restart destination server — upload metadata persisted in .backups/upload-state must allow resuming from `half`!
    await dst1.close();
    handles.pop();
    const dst2 = await startServer(dstDir);
    const probe = await fetch(`${dst2.url}/api/workspace-backup/uploads/${uploadId}`);
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ id: uploadId, received: half, total: archiveBytes.length, complete: false });

    const p2 = await fetch(`${dst2.url}/api/workspace-backup/uploads/${uploadId}?offset=${half}&total=${archiveBytes.length}`, {
      method: "PUT", headers: { "content-type": "application/octet-stream" }, body: archiveBytes.subarray(half),
    });
    expect(p2.status).toBe(200);
    expect(await p2.json()).toEqual({ id: uploadId, received: archiveBytes.length, total: archiveBytes.length, complete: true });

    const previewPath = `/api/workspace-backup/preview-jobs/${randomUUID()}`;
    expect((await postJson(dst2.url, previewPath, { id: uploadId, password: PASSWORD })).status).toBe(202);
    let opened: WorkspaceBackupPreviewStatus;
    for (;;) {
      opened = await (await fetch(`${dst2.url}${previewPath}`)).json() as WorkspaceBackupPreviewStatus;
      if (opened.state !== "running") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(opened.state).toBe("ready");
    if (opened.state === "ready") expect(opened.summary.files).toBe(404);
  }, TIMEOUT_MS);

  it("rejects wrong passwords, tampered chunks, and truncated V2 archives without writing any data", async () => {
    const sourceDir = makeTempDir("omb-v2-sec-src-");
    seedCore(sourceDir);
    mkdirSync(join(sourceDir, "workspaces", "bot-1"), { recursive: true });
    writeFileSync(join(sourceDir, "workspaces", "bot-1", "a.txt"), "alpha");
    writeFileSync(join(sourceDir, "workspaces", "bot-1", "b.txt"), "beta");

    const srv = await startServer(sourceDir, { chunkMaxEntries: 1 });
    const reqId = randomUUID();
    expect((await postJson(srv.url, `/api/workspace-backup/export-jobs/${reqId}`, { password: PASSWORD })).status).toBe(202);
    const ready = await waitForTerminal(srv.url, `/api/workspace-backup/export-jobs/${reqId}`);
    if (ready.state !== "ready") throw new Error(JSON.stringify(ready));
    const goodBytes = Buffer.from(await (await fetch(`${srv.url}/api/workspace-backup/download/${ready.id}`)).arrayBuffer());
    const tmp = makeTempDir("omb-v2-sec-arc-");
    const goodPath = join(tmp, "good.ombbackup");
    writeFileSync(goodPath, goodBytes);

    // Wrong password
    const t1 = makeTempDir("omb-v2-sec-t1-");
    await expect(stageWorkspaceBackup(t1, goodPath, { password: "wrong password here" })).rejects.toThrow(/password is incorrect/i);
    expect(readdirSync(join(t1, ".backups"))).toEqual([]);

    // Tampered byte in first data chunk
    const tampered = Buffer.from(goodBytes);
    tampered[90] ^= 0xff;
    const tamperedPath = join(tmp, "tampered.ombbackup");
    writeFileSync(tamperedPath, tampered);
    const t2 = makeTempDir("omb-v2-sec-t2-");
    await expect(stageWorkspaceBackup(t2, tamperedPath, { password: PASSWORD })).rejects.toThrow(/checksum|damaged/i);
    expect(readdirSync(join(t2, ".backups"))).toEqual([]);

    // Truncated archive
    const truncatedPath = join(tmp, "truncated.ombbackup");
    writeFileSync(truncatedPath, goodBytes.subarray(0, goodBytes.length - 10));
    const t3 = makeTempDir("omb-v2-sec-t3-");
    await expect(stageWorkspaceBackup(t3, truncatedPath, { password: PASSWORD })).rejects.toThrow(/damaged|incomplete/i);
    expect(readdirSync(join(t3, ".backups"))).toEqual([]);

    // Tampered header flags (bytes 16..19 must be 0 and authenticated)
    const badFlags = Buffer.from(goodBytes);
    badFlags[19] ^= 0x01;
    const badFlagsPath = join(tmp, "bad-flags.ombbackup");
    writeFileSync(badFlagsPath, badFlags);
    const t4 = makeTempDir("omb-v2-sec-t4-");
    await expect(stageWorkspaceBackup(t4, badFlagsPath, { password: PASSWORD })).rejects.toThrow(/flags|supported/i);
    expect(readdirSync(join(t4, ".backups"))).toEqual([]);
    expect(statSync(goodPath).size).toBe(goodBytes.length);
  }, TIMEOUT_MS);

  it("streams multi-byte UTF-8 paths across 256 KiB boundaries without corruption", () => {
    const stagedDir = makeTempDir("omb-v2-utf8-");
    const lines: string[] = [];
    let bytes = 0;
    let i = 0;
    while (bytes < 270 * 1024) {
      const entry = {
        path: `workspaces/bot-1/中文目录-${String(i).padStart(5, "0")}-🚀-笔记.txt`,
        type: "file",
        size: 5,
        mode: 0o600,
        sha256: "a".repeat(64),
      };
      const line = `${JSON.stringify(entry)}\n`;
      lines.push(line);
      bytes += Buffer.byteLength(line, "utf8");
      i++;
    }
    writeFileSync(join(stagedDir, "entries.ndjson"), lines.join(""), "utf8");
    const decoded: string[] = [];
    forEachStagedV2Entry(stagedDir, (entry) => decoded.push(entry.path));
    expect(decoded.length).toBe(i);
    expect(decoded.every((p) => !p.includes("\uFFFD") && p.includes("中文目录") && p.includes("🚀"))).toBe(true);
  });

  it("blocks secret-folder symlinks, parent-dir symlink TOCTOU, upload symlinks, cleans crashed Phase 1 jobs, and rate-limits resume password retries", async () => {
    const sourceDir = makeTempDir("omb-v2-hardening-src-");
    const outsideDir = makeTempDir("omb-v2-hardening-out-");
    seedCore(sourceDir);

    // 1. In-workspace symlink targeting .openmausbot-secrets must never be backed up.
    const wsDir = join(sourceDir, "workspaces", "bot-1");
    const secretDir = join(wsDir, ".openmausbot-secrets");
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(secretDir, "token.txt"), "top-secret-token-never-export");
    writeFileSync(join(wsDir, "normal.txt"), "regular-content");
    if (process.platform !== "win32") {
      symlinkSync(join(secretDir, "token.txt"), join(wsDir, "sneaky-link.txt"));
    }

    // 2. Crashed Phase 1 job (status='running', phase='snapshotting_core', no chunk 0) must be cleaned on startup.
    const crashedJobId = randomUUID();
    const crashedDir = join(sourceDir, ".backups", "jobs", crashedJobId);
    mkdirSync(crashedDir, { recursive: true });
    const cdb = new DatabaseSync(join(crashedDir, "state.db"));
    cdb.exec(`
      CREATE TABLE job (id TEXT PRIMARY KEY, request_id TEXT, owner TEXT, status TEXT, phase TEXT, expires_at INTEGER);
      CREATE TABLE chunks (chunk_index INTEGER PRIMARY KEY, status TEXT);
    `);
    cdb.prepare("INSERT INTO job VALUES (?, ?, 'local-owner', 'running', 'snapshotting_core', ?)")
      .run(crashedJobId, randomUUID(), Date.now() + 60_000);
    cdb.close();

    // 3. Symlink planted in .backups/uploads/ with upload-state metadata must be rejected on startup recovery.
    const outsideUploadTarget = join(outsideDir, "outside.bin");
    writeFileSync(outsideUploadTarget, "outside-secret-data");
    const fakeUploadId = randomUUID();
    if (process.platform !== "win32") {
      mkdirSync(join(sourceDir, ".backups", "uploads"), { recursive: true });
      mkdirSync(join(sourceDir, ".backups", "upload-state"), { recursive: true });
      symlinkSync(outsideUploadTarget, join(sourceDir, ".backups", "uploads", `${fakeUploadId}.ombbackup`));
      writeFileSync(join(sourceDir, ".backups", "upload-state", `${fakeUploadId}.json`), JSON.stringify({
        id: fakeUploadId, owner: "local-owner", kind: "upload", received: 19, total: 19, expires: Date.now() + 60_000, active: Date.now(),
      }));
    }

    // 4. Intermediate-directory symlink TOCTOU in writeV2DataChunk must fail closed.
    if (process.platform !== "win32") {
      const parentSwapLink = join(wsDir, "escaped-parent");
      symlinkSync(outsideDir, parentSwapLink);
      expect(() => writeV2DataChunk({
        destination: join(outsideDir, "toctou.ombpart"),
        masterKey: randomBytes(32),
        jobId: randomUUID(),
        salt: randomBytes(16),
        chunkIndex: 1,
        kind: "bulk",
        allowedRoots: [realpathSync(sourceDir)],
        checkExcludedUnderRoot: realpathSync(sourceDir),
        items: [{ path: "workspaces/bot-1/escaped-parent/outside.bin", type: "file", mode: 0o600, sourcePath: join(parentSwapLink, "outside.bin") }],
      })).toThrow(/outside the allowed backup directory/i);
      rmSync(parentSwapLink, { force: true });
    }

    const srv = await startServer(sourceDir, { chunkMaxEntries: 2 });
    // Crashed Phase 1 job was removed on startup; symlinked upload was rejected.
    expect(existsSync(crashedDir)).toBe(false);
    if (process.platform !== "win32") {
      expect((await fetch(`${srv.url}/api/workspace-backup/uploads/${fakeUploadId}`)).status).toBe(404);
      expect(existsSync(join(sourceDir, ".backups", "upload-state", `${fakeUploadId}.json`))).toBe(false);
    }

    // Export succeeds without leaking the secret file through the symlink.
    const reqId = randomUUID();
    const jobPath = `/api/workspace-backup/export-jobs/${reqId}`;
    expect((await postJson(srv.url, jobPath, { password: PASSWORD })).status).toBe(202);
    const done = await waitForTerminal(srv.url, jobPath);
    if (done.state !== "ready") throw new Error(JSON.stringify(done));
    const archiveBytes = Buffer.from(await (await fetch(`${srv.url}/api/workspace-backup/download/${done.id}`)).arrayBuffer());
    const arcFile = join(outsideDir, "clean.ombbackup");
    writeFileSync(arcFile, archiveBytes);
    const dst = makeTempDir("omb-v2-hardening-dst-");
    const staged = await stageWorkspaceBackup(dst, arcFile, { password: PASSWORD });
    commitPendingWorkspaceRestore(dst, staged.id);
    expect(applyPendingWorkspaceRestore(dst).restored).toBe(true);
    expect(readFileSync(join(dst, "workspaces", "bot-1", "normal.txt"), "utf8")).toBe("regular-content");
    expect(existsSync(join(dst, "workspaces", "bot-1", "sneaky-link.txt"))).toBe(false);
    expect(existsSync(join(dst, "workspaces", "bot-1", ".openmausbot-secrets"))).toBe(false);

    // 5. Rate-limit repeated wrong password attempts on /resume (429 after 3 failures).
    const pauseReq = randomUUID();
    const docsDir = join(sourceDir, "workspaces", "bot-1", "many-docs");
    mkdirSync(docsDir, { recursive: true });
    for (let j = 0; j < 80; j++) writeFileSync(join(docsDir, `f-${j}.txt`), `body-${j}`.repeat(20));
    expect((await postJson(srv.url, `/api/workspace-backup/export-jobs/${pauseReq}`, { password: PASSWORD })).status).toBe(202);
    await postJson(srv.url, `/api/workspace-backup/export-jobs/${pauseReq}/pause`);
    await srv.close();
    handles.pop();

    const srv2 = await startServer(sourceDir, { chunkMaxEntries: 2 });
    const recovered = await (await fetch(`${srv2.url}/api/workspace-backup/export-jobs/${pauseReq}`)).json() as WorkspaceBackupExportStatus;
    if (recovered.state === "paused_needs_key") {
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await postJson(srv2.url, `/api/workspace-backup/export-jobs/${pauseReq}/resume`, { password: `wrong-password-${attempt}` });
        expect(res.status).toBe(400);
      }
      const throttled = await postJson(srv2.url, `/api/workspace-backup/export-jobs/${pauseReq}/resume`, { password: PASSWORD });
      expect(throttled.status).toBe(429);
    }
  }, TIMEOUT_MS);

  it("enforces team-private and followed-link TOCTOU checks, non-blocking FIFO open, and exact-case parent validation on restore", async () => {
    const sourceDir = realpathSync(makeTempDir("omb-v2-extra-sec-"));
    const externalWs = realpathSync(makeTempDir("omb-v2-ext-ws-"));
    seedCore(sourceDir);

    // 1. Team-private TOCTOU inside root must be blocked by writeV2DataChunk.
    const privBotDir = join(sourceDir, "workspaces", "priv-bot");
    mkdirSync(privBotDir, { recursive: true });
    const privFile = join(privBotDir, "secret.txt");
    writeFileSync(privFile, "member-private");
    expect(() => writeV2DataChunk({
      destination: join(externalWs, "priv.ombpart"),
      masterKey: randomBytes(32),
      jobId: randomUUID(),
      salt: randomBytes(16),
      chunkIndex: 1,
      kind: "bulk",
      allowedRoots: [sourceDir],
      checkExcludedUnderRoot: sourceDir,
      privacy: { threads: new Set(), bots: new Set(["priv-bot"]), attachments: new Set() },
      items: [{ path: "workspaces/public-bot/swapped.txt", type: "file", mode: 0o600, sourcePath: privFile }],
    })).toThrow(/protected or excluded path/i);

    // 2. Followed top-level link targeting .openmausbot-secrets must be blocked by writeV2DataChunk.
    const extSecret = join(externalWs, "bot-1", ".openmausbot-secrets");
    mkdirSync(extSecret, { recursive: true });
    const extSecretFile = join(extSecret, "tok.txt");
    writeFileSync(extSecretFile, "secret-via-followed-link");
    expect(() => writeV2DataChunk({
      destination: join(externalWs, "followed.ombpart"),
      masterKey: randomBytes(32),
      jobId: randomUUID(),
      salt: randomBytes(16),
      chunkIndex: 1,
      kind: "bulk",
      allowedRoots: [sourceDir, externalWs],
      checkExcludedUnderRoot: sourceDir,
      followed: [{ name: "workspaces", target: externalWs }],
      items: [{ path: "workspaces/bot-1/tok.txt", type: "file", mode: 0o600, sourcePath: extSecretFile }],
    })).toThrow(/protected or excluded path/i);

    // 3. Planted POSIX FIFO must fail immediately via O_NONBLOCK instead of hanging the worker.
    if (process.platform !== "win32") {
      const fifoPath = join(sourceDir, "workspaces", "bot-1", "hang.fifo");
      mkdirSync(join(sourceDir, "workspaces", "bot-1"), { recursive: true });
      execFileSync("mkfifo", [fifoPath]);
      expect(() => writeV2DataChunk({
        destination: join(externalWs, "fifo.ombpart"),
        masterKey: randomBytes(32),
        jobId: randomUUID(),
        salt: randomBytes(16),
        chunkIndex: 1,
        kind: "bulk",
        allowedRoots: [realpathSync(sourceDir)],
        checkExcludedUnderRoot: realpathSync(sourceDir),
        items: [{ path: "workspaces/bot-1/hang.fifo", type: "file", mode: 0o600, sourcePath: fifoPath }],
      })).toThrow(/not regular/i);
    }

    // 4. Exact-case parent directory check rejects directory `foo` with child `Foo/bar.txt`.
    const jobId = randomUUID();
    const salt = randomBytes(16);
    const key = await passwordKey(PASSWORD, salt);
    const chunkPath = join(externalWs, "case-mismatch.ombpart");
    const indexPath = join(externalWs, "case-mismatch-index.ombpart");
    const archivePath = join(externalWs, "case-mismatch.ombbackup");
    try {
      const { record: chunkRec } = writeV2DataChunk({
        destination: chunkPath,
        masterKey: key,
        jobId,
        salt,
        chunkIndex: 0,
        kind: "core",
        items: [
          { path: "foo", type: "directory", mode: 0o700 },
          { path: "Foo/bar.txt", type: "file", mode: 0o600, content: Buffer.from("mismatch") },
        ],
      });
      const index: V2Index = {
        format: "openmaus.workspace-backup",
        archiveVersion: 2,
        summary: {
          format: "openmaus.workspace-backup",
          version: 1,
          id: jobId,
          createdAt: new Date().toISOString(),
          appVersion: "0.1.213",
          files: chunkRec.files,
          directories: chunkRec.directories,
          bytes: chunkRec.plainBytes,
          bots: 0,
          groups: 0,
          threads: 0,
          messages: 0,
          exclusions: [],
          warnings: [],
        },
        sourceDataDir: sourceDir,
        clientState: {},
        chunks: [chunkRec],
      };
      const indexRes = writeV2IndexChunk({ destination: indexPath, masterKey: key, jobId, salt, index });
      const headerBuf = encodeV2Header(jobId, salt);
      const chunkBuf = readFileSync(chunkPath);
      const indexBuf = readFileSync(indexPath);
      const footerBuf = encodeV2Footer({
        indexOffset: HEADER_V2_BYTES + chunkBuf.length,
        indexLength: indexRes.cipherBytes,
        chunkCount: 1,
        formatVersion: 2,
        jobId,
      });
      writeFileSync(archivePath, Buffer.concat([headerBuf, chunkBuf, indexBuf, footerBuf]));
    } finally {
      key.fill(0);
    }
    const targetDir = makeTempDir("omb-v2-case-dst-");
    await expect(stageWorkspaceBackup(targetDir, archivePath, { password: PASSWORD })).rejects.toThrow(/unsafe parent|backup chunk budget/i);
    expect(readdirSync(join(targetDir, ".backups"))).toEqual([]);
  }, TIMEOUT_MS);

  it("enforces archive-wide directory budgets before creation and splits chunks by serialized manifest bytes", async () => {
    // 1. Directory budget blocks implicit parent creation during tar extraction before mkdir runs.
    const tmp = makeTempDir("omb-v2-dir-budget-");
    const jobId = randomUUID();
    const salt = randomBytes(16);
    const key = await passwordKey(PASSWORD, salt);
    const chunkPath = join(tmp, "implicit-dirs.ombpart");
    const indexPath = join(tmp, "implicit-dirs-index.ombpart");
    const archivePath = join(tmp, "implicit-dirs.ombbackup");
    try {
      const { record: chunkRec } = writeV2DataChunk({
        destination: chunkPath,
        masterKey: key,
        jobId,
        salt,
        chunkIndex: 0,
        kind: "core",
        items: [
          { path: "a/b/c/d/file.txt", type: "file", mode: 0o600, content: Buffer.from("nested") },
        ],
      });
      expect(chunkRec.directories).toBe(0);
      const index: V2Index = {
        format: "openmaus.workspace-backup",
        archiveVersion: 2,
        summary: {
          format: "openmaus.workspace-backup",
          version: 1,
          id: jobId,
          createdAt: new Date().toISOString(),
          appVersion: "0.1.213",
          files: 1,
          directories: 0,
          bytes: chunkRec.plainBytes,
          bots: 0,
          groups: 0,
          threads: 0,
          messages: 0,
          exclusions: [],
          warnings: [],
        },
        sourceDataDir: tmp,
        clientState: {},
        chunks: [chunkRec],
      };
      const indexRes = writeV2IndexChunk({ destination: indexPath, masterKey: key, jobId, salt, index });
      const chunkBuf = readFileSync(chunkPath);
      const footerBuf = encodeV2Footer({
        indexOffset: HEADER_V2_BYTES + chunkBuf.length,
        indexLength: indexRes.cipherBytes,
        chunkCount: 1,
        formatVersion: 2,
        jobId,
      });
      writeFileSync(archivePath, Buffer.concat([encodeV2Header(jobId, salt), chunkBuf, readFileSync(indexPath), footerBuf]));
    } finally {
      key.fill(0);
    }
    const targetDir = makeTempDir("omb-v2-dir-budget-dst-");
    await expect(stageWorkspaceBackup(targetDir, archivePath, { password: PASSWORD })).rejects.toThrow(/backup chunk budget/i);
    expect(readdirSync(join(targetDir, ".backups"))).toEqual([]);

    // Direct tar extraction with maxDirs=0 must reject before creating any implicit parent directories.
    const rawTar = join(tmp, "raw.tar");
    const extractTarget = makeTempDir("omb-v2-extract-dirs-");
    const decryptKey = randomBytes(32);
    const decryptJob = randomUUID();
    const decryptSalt = randomBytes(16);
    const encChunk = join(tmp, "enc.ombpart");
    const { record: rawRec } = writeV2DataChunk({
      destination: encChunk,
      masterKey: decryptKey,
      jobId: decryptJob,
      salt: decryptSalt,
      chunkIndex: 0,
      kind: "core",
      items: [{ path: "x/y/z.txt", type: "file", mode: 0o600, content: Buffer.from("hi") }],
    });
    const encFd = openSync(encChunk, "r");
    try {
      decryptV2ChunkFromFd({
        fd: encFd,
        offset: 0,
        expectedLength: rawRec.cipherBytes,
        expectedSha256: rawRec.cipherSha256,
        expectedIndex: 0,
        expectedFlags: CHUNK_FLAG_CORE,
        headerFlags: 0,
        masterKey: decryptKey,
        jobId: decryptJob,
        salt: decryptSalt,
        outputPath: rawTar,
        maxPlainBytes: rawRec.cipherBytes - CHUNK_FRAME_OVERHEAD,
      });
    } finally { closeSync(encFd); }
    expect(() => extractAuthenticatedV2ChunkTar(rawTar, extractTarget, new Set([extractTarget]), {
      maxFiles: 1,
      maxPlainBytes: 100,
      maxDirs: 0,
    })).toThrow(/backup chunk budget/i);
    expect(readdirSync(extractTarget)).toEqual([]);

    // Mismatched manifest directory count (chunk declares 0 dirs, manifest lists 2 dirs) fails before materializing dirs.
    const mismatchJob = randomUUID();
    const mismatchSalt = randomBytes(16);
    const mismatchKey = await passwordKey(PASSWORD, mismatchSalt);
    const mismatchChunkPath = join(tmp, "mismatch.ombpart");
    const mismatchIndexPath = join(tmp, "mismatch-index.ombpart");
    const mismatchArchivePath = join(tmp, "mismatch.ombbackup");
    try {
      const { record: dirChunk } = writeV2DataChunk({
        destination: mismatchChunkPath,
        masterKey: mismatchKey,
        jobId: mismatchJob,
        salt: mismatchSalt,
        chunkIndex: 0,
        kind: "core",
        items: [
          { path: "d1", type: "directory", mode: 0o700 },
          { path: "d1/d2", type: "directory", mode: 0o700 },
        ],
      });
      const fakeIndex: V2Index = {
        format: "openmaus.workspace-backup",
        archiveVersion: 2,
        summary: {
          format: "openmaus.workspace-backup",
          version: 1,
          id: mismatchJob,
          createdAt: new Date().toISOString(),
          appVersion: "0.1.213",
          files: 0,
          directories: 0,
          bytes: 0,
          bots: 0,
          groups: 0,
          threads: 0,
          messages: 0,
          exclusions: [],
          warnings: [],
        },
        sourceDataDir: tmp,
        clientState: {},
        chunks: [{ ...dirChunk, entries: 0, directories: 0 }],
      };
      const fakeIdxRes = writeV2IndexChunk({ destination: mismatchIndexPath, masterKey: mismatchKey, jobId: mismatchJob, salt: mismatchSalt, index: fakeIndex });
      const mismatchChunkBuf = readFileSync(mismatchChunkPath);
      const mismatchFooter = encodeV2Footer({
        indexOffset: HEADER_V2_BYTES + mismatchChunkBuf.length,
        indexLength: fakeIdxRes.cipherBytes,
        chunkCount: 1,
        formatVersion: 2,
        jobId: mismatchJob,
      });
      writeFileSync(mismatchArchivePath, Buffer.concat([encodeV2Header(mismatchJob, mismatchSalt), mismatchChunkBuf, readFileSync(mismatchIndexPath), mismatchFooter]));
    } finally {
      mismatchKey.fill(0);
    }
    const mismatchTarget = makeTempDir("omb-v2-mismatch-dst-");
    await expect(stageWorkspaceBackup(mismatchTarget, mismatchArchivePath, { password: PASSWORD })).rejects.toThrow(/do not match the backup chunk manifest/i);
    expect(readdirSync(join(mismatchTarget, ".backups"))).toEqual([]);

    // 2. Chunk planner splits quote-heavy long paths so every planned chunk stays within MAX_V2_CHUNK_MANIFEST_BYTES.
    const dbDir = makeTempDir("omb-v2-plan-quotes-");
    const db = new DatabaseSync(join(dbDir, "state.db"));
    try {
      db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
      db.exec(JOB_SCHEMA_SQL);
      db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, cipher_bytes, cipher_sha256, file_name, committed_at) VALUES (0, 'core', 'committed', 1, 1, 0, 10, 100, ?, '000000.ombpart', ?)")
        .run("a".repeat(64), Date.now());
      const insert = db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index, special_kind) VALUES (?, ?, '', 'directory', 0, 448, NULL, NULL)");
      const quotePrefix = Array.from({ length: 18 }, () => '"'.repeat(210)).join("/");
      db.exec("BEGIN");
      for (let i = 0; i < 5_000; i++) {
        const rel = `workspaces/bot-1/${quotePrefix}/d-${String(i).padStart(4, "0")}`;
        insert.run(rel, rel.toLowerCase());
      }
      db.exec("COMMIT");
      const plan = planBulkChunks(db, 5_000, 128 * 1024 ** 2);
      expect(plan.totalChunks).toBeGreaterThan(2);
      const chunkIds = db.prepare("SELECT chunk_index FROM chunks WHERE kind = 'bulk' ORDER BY chunk_index").all() as Array<{ chunk_index: number }>;
      for (const { chunk_index } of chunkIds) {
        const rows = db.prepare("SELECT path, type, size, mode FROM entries WHERE chunk_index = ?").all(chunk_index) as Array<{ path: string; type: string; size: number; mode: number }>;
        const ndjsonBytes = Buffer.byteLength(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
        expect(ndjsonBytes).toBeLessThanOrEqual(MAX_V2_CHUNK_MANIFEST_BYTES);
      }
    } finally {
      db.close();
    }
  });
});
