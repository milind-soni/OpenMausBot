// Archive work is mocked so revocation can be held at a deterministic boundary.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceBackupSummary, WorkspaceBusyReason } from "../shared/workspace-backup.ts";
import { resolveRequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";
import { userError, userErrorThrown } from "./user-errors.ts";

const archive = vi.hoisted(() => ({ create: vi.fn(), stage: vi.fn(), commit: vi.fn(), remove: vi.fn() }));
vi.mock("./workspace-backup.ts", async (original) => ({
  ...await original<typeof import("./workspace-backup.ts")>(),
  createWorkspaceBackup: archive.create, stageWorkspaceBackup: archive.stage,
  commitPendingWorkspaceRestore: archive.commit, removeWorkspaceBackupJob: archive.remove,
}));
// Opening a backup runs in a worker; here it is the same mock a request-thread stage was.
vi.mock("./workspace-backup-transfer.ts", async (original) => ({
  ...await original<typeof import("./workspace-backup-transfer.ts")>(), stageWorkspaceBackupInWorker: archive.stage,
}));
import { createWorkspaceBackupRoutes, isWorkspaceBackupSessionControl } from "./workspace-backup-http.ts";
import { MAX_WORKSPACE_BACKUP_UPLOAD_BYTES } from "./workspace-backup.ts";

const PASSWORD = "fixture password 123";
let dataDir: string;
let server: Server;
let url: string;
let sessions: SessionRegistry;
let maintenance: WorkspaceBackupMaintenance;
let admin: ReturnType<SessionRegistry["issue"]>;

function fakeArchive() {
  const id = randomUUID();
  const directory = join(dataDir, ".backups", id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "workspace.ombbackup");
  writeFileSync(path, "fixture encrypted bytes", { mode: 0o600 });
  const summary: WorkspaceBackupSummary = { format: "openmaus.workspace-backup", version: 1, id, createdAt: "2026-09-11T00:00:00Z", appVersion: "0.1.71", files: 1, directories: 0, bytes: 23, bots: 0, groups: 0, threads: 0, messages: 0, exclusions: [], warnings: [] };
  return { id, path, summary };
}

beforeEach(async () => {
  vi.resetAllMocks();
  dataDir = mkdtempSync(join(tmpdir(), "omb-backup-http-"));
  maintenance = new WorkspaceBackupMaintenance();
  sessions = new SessionRegistry({ file: join(dataDir, "sessions.json") });
  admin = sessions.issue({ label: "Fixture admin", scopes: ["admin", "client"] });
  archive.create.mockImplementation(async () => fakeArchive());
  archive.stage.mockImplementation(async () => fakeArchive());
  archive.commit.mockImplementation((_dataDir: string, id: string) => ({ id, restartRequired: true }));
  archive.remove.mockImplementation((_dataDir: string, id: string) => rmSync(join(dataDir, ".backups", id), { recursive: true, force: true }));
  await listen();
});

/** Serves the backup routes; `extra` adds options such as a launcher restart. */
async function listen(extra: Partial<Parameters<typeof createWorkspaceBackupRoutes>[0]> = {}) {
  const authenticate = (req: IncomingMessage) => resolveRequestAuth(req, { sessions, cookieName: "fixture", streamPath: "/api/events", url: new URL(req.url!, url) });
  const routes = createWorkspaceBackupRoutes({
    dataDir, appVersion: "0.1.71", restored: {}, resumableExports: false,
    readBody: async (req, limit = 1_000_000) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > limit) throw Object.assign(new Error("body too large"), { status: 413 });
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    },
    authorized: (req, original) => {
      const current = authenticate(req).auth;
      return Boolean(current?.scopes.includes("admin") && current.kind === original.kind &&
        (current.kind !== "session" || (original.kind === "session" && current.session.id === original.session.id)));
    },
    status: () => ({ busy: maintenance.active, pendingRestore: maintenance.pendingRestore }),
    exclusive: (work, keepLocked) => maintenance.run(work, { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} }, keepLocked),
    ...extra,
  });
  server = createServer(async (req, res) => {
    const path = new URL(req.url!, url).pathname;
    const method = req.method!;
    const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    let release: (() => void) | undefined;
    try {
      const gate = authenticate(req);
      if (!gate.auth) return json(gate.status, { error: gate.error });
      if (await routes(req, res, path, gate.auth)) return;
      if (!isWorkspaceBackupSessionControl(method, path)) release = maintenance.request();
      if (method === "GET" && path === "/api/auth/sessions") return json(200, { sessions: sessions.list() });
      if (method === "POST" && path === "/api/auth/logout") {
        if (gate.auth.kind === "session") sessions.revoke(gate.auth.session.id);
        return json(200, { ok: true });
      }
      if (method === "DELETE" && /^\/api\/auth\/sessions\/[\w-]+$/.test(path)) return json(200, { ok: sessions.revoke(path.split("/").at(-1)!) });
      json(404, { error: "Fixture route not found" });
    } catch (error) { json((error as { status?: number }).status ?? 500, { error: error instanceof Error ? error.message : String(error) }); }
    finally { release?.(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not listen");
  url = `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
});

function post(path: string, body: unknown, token = admin.token) {
  return fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
}

function get(path: string, token = admin.token) {
  return fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

it("finds the original export after a lost response and allows only its own session to download it", async () => {
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const starting = new Promise<void>((resolve) => { started = resolve; });
  const artifact = fakeArchive();
  archive.create.mockImplementationOnce(async () => {
    started();
    await held;
    return artifact;
  });
  const body = JSON.stringify({ password: PASSWORD });
  const connection = request(`${url}${path}`, { method: "POST", headers: {
    authorization: `Bearer ${admin.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body),
  } });
  const closed = new Promise<void>((resolve) => connection.once("close", resolve));
  connection.on("error", () => {});
  connection.end(body);
  const other = sessions.issue({ label: "Another admin session", scopes: ["admin", "client"] });
  try {
    await starting;
    connection.destroy();
    await closed;
    const retry = await post(path, { password: PASSWORD });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({ state: "running" });
    expect(await (await get(path)).json()).toEqual({ state: "running" });
    expect((await get(path, other.token)).status).toBe(404);
    expect((await post(`/api/workspace-backup/export-jobs/${randomUUID()}`, { password: PASSWORD })).status).toBe(409);
    expect((await post("/api/workspace-backup/export", { password: PASSWORD })).status).toBe(409);
    expect(maintenance.active).toBe(true);
  } finally { release(); }
  const ready = { state: "ready", id: artifact.id, filename: "OpenMausBot-2026-09-11.ombbackup" };
  await expect.poll(async () => (await get(path)).json()).toMatchObject(ready);
  expect(await (await post(path, { password: PASSWORD })).json()).toMatchObject(ready);
  expect(archive.create).toHaveBeenCalledOnce();
  const download = `/api/workspace-backup/download/${artifact.id}`;
  expect(await (await get(download)).text()).toBe("fixture encrypted bytes");
  expect((await get(download, other.token)).status).toBe(404);
});

/** An archive that runs until its signal stops it, as the worker does; `started` once it runs. */
function heldArchive() {
  let started!: (signal: AbortSignal) => void;
  const starting = new Promise<AbortSignal>((resolve) => { started = resolve; });
  archive.create.mockImplementationOnce((_dataDir: string, _options: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
    started(signal);
    const stopped = () => reject(new Error("The backup worker stopped before completing. Try again."));
    if (signal.aborted) stopped(); else signal.addEventListener("abort", stopped, { once: true });
  }));
  return starting;
}

it("stops an export that answers only once it is made when its client hangs up, and opens the workspace again", async () => {
  const starting = heldArchive();
  const body = JSON.stringify({ password: PASSWORD });
  const connection = request(`${url}/api/workspace-backup/export`, { method: "POST", headers: {
    authorization: `Bearer ${admin.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body),
  } });
  const closed = new Promise<void>((resolve) => connection.once("close", resolve));
  connection.on("error", () => {});
  connection.end(body);
  const signal = await starting;
  expect(maintenance.active).toBe(true);
  expect(signal.aborted).toBe(false);
  connection.destroy();
  await closed;
  await vi.waitFor(() => expect(maintenance.active).toBe(false), { timeout: 10_000 });
  expect(signal.aborted).toBe(true);
  // The next export is taken, not refused as "another backup operation is in progress".
  expect((await post("/api/workspace-backup/export", { password: PASSWORD })).status).toBe(200);
  expect(archive.create).toHaveBeenCalledTimes(2);
});

it("ends an export that runs past its cap, and opens the workspace again", async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await listen({ exportMaxMs: 50 });
  const starting = heldArchive();
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  expect((await post(path, { password: PASSWORD })).status).toBe(202);
  await starting;
  await expect.poll(async () => (await get(path)).json(), { timeout: 10_000 }).toEqual({ state: "failed", error: "The backup worker stopped before completing. Try again." });
  expect(maintenance.active).toBe(false);
  expect((await post(`/api/workspace-backup/export-jobs/${randomUUID()}`, { password: PASSWORD })).status).toBe(202);
});

it("stops an export job whose session signs out while it runs, and opens the workspace again", async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await listen({ sessionCheckMs: 20 });
  const starting = heldArchive();
  expect((await post(`/api/workspace-backup/export-jobs/${randomUUID()}`, { password: PASSWORD })).status).toBe(202);
  const signal = await starting;
  expect(maintenance.active).toBe(true);
  expect((await post("/api/auth/logout", {})).status).toBe(200);
  await vi.waitFor(() => expect(maintenance.active).toBe(false), { timeout: 10_000 });
  expect(signal.aborted).toBe(true);
  const other = sessions.issue({ label: "Another admin session", scopes: ["admin", "client"] });
  expect((await post(`/api/workspace-backup/export-jobs/${randomUUID()}`, { password: PASSWORD }, other.token)).status).toBe(202);
});

it("cleans up a completed asynchronous export if the initiating session was revoked", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const artifact = fakeArchive();
  archive.create.mockImplementationOnce(async () => { await held; return artifact; });
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  try {
    expect((await post(path, { password: PASSWORD })).status).toBe(202);
    expect((await post("/api/auth/logout", {})).status).toBe(200);
  } finally { release(); }
  await vi.waitFor(() => expect(archive.remove).toHaveBeenCalledWith(dataDir, artifact.id));
  expect(existsSync(artifact.path)).toBe(false);
  expect((await get(path)).status).toBe(401);
  expect((await get(`/api/workspace-backup/download/${artifact.id}`)).status).toBe(401);
});

it("reports a failed job when polled and accepts a new explicit export", async () => {
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  archive.create.mockRejectedValueOnce(new Error("Fixture archive failed"));
  expect((await post(path, { password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(path)).json()).toEqual({ state: "failed", error: "Fixture archive failed" });
  expect(await (await post(path, { password: PASSWORD })).json()).toEqual({ state: "failed", error: "Fixture archive failed" });
  expect(archive.create).toHaveBeenCalledOnce();
  const retry = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  expect((await post(retry, { password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(retry)).json()).toMatchObject({ state: "ready", expiresInMs: expect.any(Number) });
  expect(archive.create).toHaveBeenCalledTimes(2);
});

it("retains each successful async archive for one hour from completion, and for an hour after it was last downloaded", async () => {
  const first = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  const artifact = fakeArchive();
  archive.create.mockResolvedValueOnce(artifact);
  expect((await post(first, { password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(first)).json()).toMatchObject({ state: "ready" });
  const { expiresInMs } = await (await get(first)).json() as { expiresInMs: number };
  expect(expiresInMs).toBeGreaterThan(59 * 60_000);
  expect((await post("/api/workspace-backup/export", { password: PASSWORD })).status).toBe(200);
  const download = `/api/workspace-backup/download/${artifact.id}`;
  const made = Date.now(), minutes = (count: number) => made + count * 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(minutes(30));
  try {
    // A large backup is still coming down, or being taken again, when its first hour ends.
    expect((await get(download)).status).toBe(200);
    clock.mockReturnValue(minutes(75));
    expect(await (await get(first)).json()).toMatchObject({ state: "ready", id: artifact.id });
    expect(existsSync(artifact.path)).toBe(true);
    clock.mockReturnValue(minutes(95));
    expect((await get(first)).status).toBe(404);
    expect((await get(download)).status).toBe(404);
    expect(existsSync(artifact.path)).toBe(false);
  } finally { clock.mockRestore(); }
});

it("schedules cleanup for an interrupted export that left a snapshot but no archive", async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const id = randomUUID();
  const directory = join(dataDir, ".backups", id);
  mkdirSync(join(directory, "snapshot"), { recursive: true });
  const createdAt = new Date(Date.now() - 60 * 60_000 + 5_000);
  utimesSync(directory, createdAt, createdAt);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await listen();
    expect(existsSync(directory)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(archive.remove).toHaveBeenCalledWith(dataDir, id);
    expect(existsSync(directory)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("carries a fixed backup refusal and its redacted string path to the client", async () => {
  const params = { path: "workspaces/ws/project/loop" };
  archive.create.mockRejectedValueOnce(userErrorThrown("serverError.backup.recursiveLink", params));
  const response = await post("/api/workspace-backup/export", { password: PASSWORD });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual(userError("serverError.backup.recursiveLink", params));
});

it.each(["revoke", "logout"])("keeps session controls authenticated and usable during a held export (%s)", async (action) => {
  let started!: () => void;
  let release!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const output = fakeArchive();
  archive.create.mockImplementationOnce(async () => { started(); await held; return output; });
  const exporting = post("/api/workspace-backup/export", { password: PASSWORD });
  try {
    await starting;
    expect(maintenance.active).toBe(true);
    const member = sessions.issue({ label: "Fixture member", scopes: ["client"] });
    expect((await fetch(`${url}/api/auth/sessions`, { headers: { authorization: `Bearer ${member.token}` } })).status).toBe(403);
    expect((await fetch(`${url}/api/auth/sessions`)).status).toBe(200);
    expect((await fetch(`${url}/api/bots`)).status).toBe(503);
    const response = action === "logout"
      ? await post("/api/auth/logout", {})
      : await fetch(`${url}/api/auth/sessions/${admin.session.id}`, { method: "DELETE" });
    expect(response.status).toBe(200);
  } finally { release(); }
  expect((await exporting).status).toBe(403);
  expect(archive.remove).toHaveBeenCalledWith(dataDir, output.id);
  expect(existsSync(join(dataDir, ".backups", output.id))).toBe(false);
  expect(maintenance.active).toBe(false);
});

it("does not broaden maintenance exemptions beyond the three exact session routes", () => {
  for (const [method, path] of [["GET", "/api/auth/sessions"], ["POST", "/api/auth/logout"], ["DELETE", "/api/auth/sessions/fixture-id"]]) expect(isWorkspaceBackupSessionControl(method, path)).toBe(true);
  for (const [method, path] of [["POST", "/api/auth/sessions"], ["GET", "/api/auth/logout"], ["DELETE", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/id/extra"], ["GET", "/api/auth/sessions/"], ["POST", "/api/auth/pairing"], ["PATCH", "/api/settings"]]) expect(isWorkspaceBackupSessionControl(method, path)).toBe(false);
});

it("keeps a validated stage after rejecting a malformed or oversized upload", async () => {
  const uploaded = await fetch(`${url}/api/workspace-backup/upload`, { method: "POST", headers: { authorization: `Bearer ${admin.token}` }, body: "fixture bytes" }).then((response) => response.json()) as { id: string };
  const preview = await post("/api/workspace-backup/preview", { id: uploaded.id, password: PASSWORD }).then((response) => response.json()) as { id: string };
  for (const length of ["0", String(MAX_WORKSPACE_BACKUP_UPLOAD_BYTES + 1)]) {
    const status = await new Promise<number>((resolve, reject) => {
      const upload = request(`${url}/api/workspace-backup/upload`, { method: "POST", headers: { authorization: `Bearer ${admin.token}`, "content-length": length }, signal: AbortSignal.timeout(5000) }, (response) => { response.resume(); resolve(response.statusCode!); });
      upload.on("error", reject);
      upload.end();
    });
    expect(status).toBe(413);
    expect(existsSync(join(dataDir, ".backups", preview.id))).toBe(true);
  }
  expect((await post("/api/workspace-backup/restore", { id: preview.id, confirmation: "REPLACE" })).status).toBe(200);
  expect(archive.commit).toHaveBeenCalledWith(dataDir, preview.id);
});

it("keeps an upload in parts, and the check of it, to the admin session that sent it", async () => {
  const id = randomUUID(), bytes = Buffer.from("fixture encrypted bytes");
  const part = (token: string, offset: number, body: Buffer) => fetch(`${url}/api/workspace-backup/uploads/${id}?offset=${offset}&total=${bytes.length}`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body,
  });
  const member = sessions.issue({ label: "Fixture member", scopes: ["client"] });
  const other = sessions.issue({ label: "Other admin", scopes: ["admin", "client"] });
  expect((await part(member.token, 0, bytes.subarray(0, 10))).status).toBe(403);
  expect((await part(admin.token, 0, bytes.subarray(0, 10))).status).toBe(200);
  // Another admin's session neither sees it, adds to it, nor starts one of its own over it.
  expect((await get(`/api/workspace-backup/uploads/${id}`, other.token)).status).toBe(404);
  expect((await part(other.token, 10, bytes.subarray(10))).status).toBe(404);
  expect((await part(other.token, 0, bytes.subarray(0, 10))).status).toBe(404);
  // Nor cancels it: only its own session's cancel removes it, and a member may not ask at all.
  const cancel = (token: string) => fetch(`${url}/api/workspace-backup/uploads/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  expect([(await cancel(member.token)).status, (await cancel(other.token)).status]).toEqual([403, 200]);
  expect(readdirSync(join(dataDir, ".backups", "uploads"))).toEqual([`${id}.ombbackup`]);
  expect((await cancel(admin.token)).status).toBe(200);
  expect([(await get(`/api/workspace-backup/uploads/${id}`)).status, readdirSync(join(dataDir, ".backups", "uploads"))]).toEqual([404, []]);
  expect((await part(admin.token, 0, bytes.subarray(0, 10))).status).toBe(200);
  expect(await (await part(admin.token, 10, bytes.subarray(10))).json()).toMatchObject({ received: bytes.length, complete: true });
  const job = `/api/workspace-backup/preview-jobs/${randomUUID()}`;
  expect((await post(job, { id, password: PASSWORD }, other.token)).status).toBe(404);
  expect((await post(job, { id, password: PASSWORD }, member.token)).status).toBe(403);
  expect((await post(job, { id, password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(job)).json()).toMatchObject({ state: "ready" });
  expect((await get(job, other.token)).status).toBe(404);
  expect(archive.stage).toHaveBeenCalledOnce();
});

it("keeps an upload's file while it is being opened, and nothing of it once it was cancelled or the disk had no room to open it", async () => {
  const upload = async () => {
    const id = randomUUID();
    expect((await fetch(`${url}/api/workspace-backup/uploads/${id}?offset=0&total=7`, { method: "PUT", headers: { authorization: `Bearer ${admin.token}` }, body: "fixture" })).status).toBe(200);
    return { id, file: join(dataDir, ".backups", "uploads", `${id}.ombbackup`) };
  };
  const cancel = (id: string) => fetch(`${url}/api/workspace-backup/uploads/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin.token}` } });
  // Cancelled while the worker reads it (a dialog closed during the check): the file stays until the worker is done.
  const first = await upload();
  let opened!: (staged: ReturnType<typeof fakeArchive>) => void, there = false;
  archive.stage.mockImplementationOnce(() => new Promise((resolve) => { opened = resolve; }));
  const job = `/api/workspace-backup/preview-jobs/${randomUUID()}`;
  expect((await post(job, { id: first.id, password: PASSWORD })).status).toBe(202);
  await expect.poll(() => archive.stage.mock.calls.length).toBe(1);
  // Another upload from this session waits for the check, however long that takes, and does not remove the file under it.
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  const other = await fetch(`${url}/api/workspace-backup/uploads/${randomUUID()}?offset=0&total=7`, { method: "PUT", headers: { authorization: `Bearer ${admin.token}` }, body: "another" }).finally(() => later.mockRestore());
  expect([other.status, (await other.json() as { error: string }).error]).toEqual([409, "Another backup is being uploaded here. Wait for it to finish, then try again."]);
  expect((await cancel(first.id)).status).toBe(200);
  there = existsSync(first.file);
  const staged = fakeArchive();
  opened(staged);
  await expect.poll(async () => (await get(job)).json()).toMatchObject({ state: "failed" });
  expect([there, existsSync(first.file), existsSync(join(dataDir, ".backups", staged.id))]).toEqual([true, false, false]);
  expect((await post("/api/workspace-backup/restore", { id: staged.id, confirmation: "REPLACE" })).status).toBe(404);

  // No room to open it: the upload is not left holding what room there was. Any other failure leaves it for another try.
  const second = await upload();
  archive.stage.mockRejectedValueOnce(new Error("The backup password is incorrect, or the backup file is damaged. Nothing was restored."));
  expect((await post("/api/workspace-backup/preview", { id: second.id, password: PASSWORD })).status).toBe(400);
  expect(existsSync(second.file)).toBe(true);
  archive.stage.mockRejectedValueOnce(new Error(`ENOSPC: no space left on device, write '${dataDir}/.backups/job/archive.tar'`));
  const full = await post("/api/workspace-backup/preview", { id: second.id, password: PASSWORD });
  const said = await full.text();
  expect([full.status, said.includes(dataDir), JSON.parse(said).error]).toEqual([400, false, expect.stringMatching(/ran out of room/u)]);
  expect([existsSync(second.file), (await get(`/api/workspace-backup/uploads/${second.id}`)).status]).toEqual([false, 404]);
});

it("keeps an export a download holds when its first hour ends, and removes it by itself when the hold ends", async () => {
  const job = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  const artifact = fakeArchive();
  archive.create.mockResolvedValueOnce(artifact);
  const made = Date.now(), minutes = (count: number) => made + count * 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(made);
  // The cleanup's own timer, run by hand: nothing here waits an hour, and no request prompts the removal.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await post(job, { password: PASSWORD })).status).toBe(202);
    for (;;) {
      const state = (await (await get(job)).json() as { state: string }).state;
      if (state === "ready") break;
      await vi.advanceTimersByTimeAsync(1);
    }
    clock.mockReturnValue(minutes(30));
    const download = await get(`/api/workspace-backup/download/${artifact.id}`);
    expect([download.status, await download.text()]).toEqual([200, "fixture encrypted bytes"]);
    // The hour since it was made is up, but it was downloaded half an hour ago: kept, and its job with it.
    clock.mockReturnValue(minutes(61));
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(existsSync(artifact.path)).toBe(true);
    expect(await (await get(job)).json()).toMatchObject({ state: "ready", id: artifact.id });
    // An hour after the download: removed by the timer that was set again, before anything asks.
    clock.mockReturnValue(minutes(91));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(existsSync(artifact.path)).toBe(false);
    expect((await get(job)).status).toBe(404);
  } finally { vi.useRealTimers(); clock.mockRestore(); }
});

it("accepts drafts between 1 and 2 MiB and enforces the preference cap in UTF-8 bytes", async () => {
  const clientState = { "omb-drafts": "a".repeat(1536 * 1024) };
  expect((await post("/api/workspace-backup/export", { password: PASSWORD, clientState })).status).toBe(200);
  expect(archive.create.mock.calls[0][1].clientState).toEqual(clientState);
  // Fits the request framing allowance but exceeds the preference byte cap; string.length alone would accept it.
  const tooLarge = { "omb-drafts": "é".repeat(1024 ** 2) };
  const rejected = await post("/api/workspace-backup/export", { password: PASSWORD, clientState: tooLarge });
  expect(rejected.status).toBe(413);
  expect((await rejected.json() as { error: string }).error).toContain("2 MB backup preference limit");
  expect(archive.create).toHaveBeenCalledOnce();
  expect(readdirSync(join(dataDir, ".backups"))).toHaveLength(1);
});

async function stagedRestore() {
  const uploaded = await fetch(`${url}/api/workspace-backup/upload`, { method: "POST", headers: { authorization: `Bearer ${admin.token}` }, body: "fixture bytes" }).then((response) => response.json()) as { id: string };
  return await post("/api/workspace-backup/preview", { id: uploaded.id, password: PASSWORD }).then((response) => response.json()) as { id: string };
}

function status() {
  return fetch(`${url}/api/workspace-backup/status`, { headers: { authorization: `Bearer ${admin.token}` } }).then((response) => response.json()) as Promise<Record<string, unknown>>;
}

it("restarts a server its launcher starts again (My Cloud) once a restore commits, after answering", async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const restart = vi.fn();
  await listen({ restart });
  expect(await status()).toMatchObject({ restarts: true, pendingRestore: false });
  const preview = await stagedRestore();
  expect(restart).not.toHaveBeenCalled();
  const restored = await post("/api/workspace-backup/restore", { id: preview.id, confirmation: "REPLACE" });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ restarting: true, restoreId: preview.id });
  await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  expect(await status()).toMatchObject({ restarts: true, pendingRestore: true });
});

it("leaves the restart to the person where no launcher restarts the server", async () => {
  expect(await status()).not.toHaveProperty("restarts");
  const preview = await stagedRestore();
  const restored = await post("/api/workspace-backup/restore", { id: preview.id, confirmation: "REPLACE" });
  expect(restored.status).toBe(200);
  expect(await restored.json()).not.toHaveProperty("restarting");
  expect(await status()).toMatchObject({ pendingRestore: true });
  expect((await post(`/api/workspace-backup/export-jobs/${randomUUID()}`, { password: PASSWORD })).status).toBe(409);
  expect(archive.create).not.toHaveBeenCalled();
});

/** Serves the routes over a workspace that is busy with `reasons`, told to a person who sees `seen` bots and groups. */
async function listenBusy(reasons: WorkspaceBusyReason[], seen: string[] = ["vic", "eric", "room"]) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const sees = { bot: (id: string) => seen.includes(id), group: (id: string) => seen.includes(id) };
  await listen({
    busy: { reasons: () => reasons, sees: () => sees },
    exclusive: (work, keepLocked) => maintenance.run(work, { idle: () => reasons.length === 0, reasons: () => reasons, pause: () => {}, resume: () => {}, flush: async () => {} }, keepLocked),
  });
}
const OLD_BUSY_LINE = "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.";

it("says on status what keeps the workspace busy, naming only what the person may see", async () => {
  // Without the hook (an embedder that says nothing of it) the answer is as it was.
  expect(await (await get("/api/workspace-backup/status")).json()).not.toHaveProperty("reasons");
  await listenBusy([
    { kind: "turn", botId: "vic", waitingOnPerson: false }, { kind: "turn", botId: "eric", waitingOnPerson: true },
    { kind: "turn", botId: "someone-elses", waitingOnPerson: false }, { kind: "group", groupId: "room" }, { kind: "background" },
  ]);
  const status = await (await get("/api/workspace-backup/status")).json();
  // `busy` stays "a backup is running": older clients disable everything on it.
  expect(status).toMatchObject({ busy: false, pendingRestore: false, reasons: [
    { kind: "turn", botId: "vic", waitingOnPerson: false }, { kind: "turn", botId: "eric", waitingOnPerson: true },
    { kind: "group", groupId: "room" }, { kind: "background" }, { kind: "unseen", count: 1 },
  ] });
  expect(JSON.stringify(status)).not.toContain("someone-elses");
});

it("refuses a direct export and a restore with a 409 that keeps the English and adds the code and reasons", async () => {
  await listenBusy([{ kind: "turn", botId: "vic", waitingOnPerson: true }, { kind: "automation", botId: "hidden" }]);
  const direct = await post("/api/workspace-backup/export", { password: PASSWORD });
  expect(direct.status).toBe(409);
  expect(await direct.json()).toEqual({ error: OLD_BUSY_LINE, code: "workspace-busy", reasons: [{ kind: "turn", botId: "vic", waitingOnPerson: true }, { kind: "unseen", count: 1 }] });
  expect(archive.create).not.toHaveBeenCalled();
  // A restore is refused the same way, before anything is replaced.
  const uploaded = await fetch(`${url}/api/workspace-backup/upload`, { method: "POST", headers: { authorization: `Bearer ${admin.token}` }, body: "fixture bytes" }).then((response) => response.json()) as { id: string };
  const preview = await post("/api/workspace-backup/preview", { id: uploaded.id, password: PASSWORD }).then((response) => response.json()) as { id: string };
  const restore = await post("/api/workspace-backup/restore", { id: preview.id, confirmation: "REPLACE" });
  expect(restore.status).toBe(409);
  expect(await restore.json()).toMatchObject({ error: OLD_BUSY_LINE, code: "workspace-busy", reasons: [{ kind: "turn", botId: "vic" }, { kind: "unseen", count: 1 }] });
  expect(archive.commit).not.toHaveBeenCalled();
});

it("names in a refused export job only what the person may see", async () => {
  await listenBusy([{ kind: "turn", botId: "someone-elses", waitingOnPerson: false }, { kind: "turn", botId: "vic", waitingOnPerson: false }, { kind: "group", groupId: "private-room" }]);
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  expect((await post(path, { password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(path)).json(), { timeout: 10_000 }).toEqual({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy",
    reasons: [{ kind: "turn", botId: "vic", waitingOnPerson: false }, { kind: "unseen", count: 2 }] });
});

it("ends a refused export job failed with the English, the code and the reasons", async () => {
  await listenBusy([{ kind: "background" }]);
  const path = `/api/workspace-backup/export-jobs/${randomUUID()}`;
  expect((await post(path, { password: PASSWORD })).status).toBe(202);
  await expect.poll(async () => (await get(path)).json(), { timeout: 10_000 }).toEqual({ state: "failed", error: OLD_BUSY_LINE, code: "workspace-busy", reasons: [{ kind: "background" }] });
  expect(maintenance.active).toBe(false);
});

it("forwards coreOnly only when requested on export", async () => {
  const normal = await post("/api/workspace-backup/export", { password: PASSWORD });
  expect(normal.status).toBe(200);
  expect(archive.create).toHaveBeenLastCalledWith(
    dataDir,
    expect.not.objectContaining({ coreOnly: true }),
    expect.any(AbortSignal),
  );

  const coreOnly = await post("/api/workspace-backup/export", { password: PASSWORD, coreOnly: true });
  expect(coreOnly.status).toBe(200);
  expect(archive.create).toHaveBeenLastCalledWith(
    dataDir,
    expect.objectContaining({ coreOnly: true }),
    expect.any(AbortSignal),
  );
});
