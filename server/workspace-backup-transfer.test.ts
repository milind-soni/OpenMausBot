// A real encrypted backup through the routes a large one takes: made by a job, downloaded in ranges, uploaded in parts,
// opened by a job in the worker. Nothing here is mocked.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { WorkspaceBackupExportStatus, WorkspaceBackupPreviewStatus } from "../shared/workspace-backup.ts";
import { createWorkspaceBackupRoutes } from "./workspace-backup-http.ts";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";
import { MAX_UPLOAD_PART_BYTES, noRoomText } from "./workspace-backup-transfer.ts";

const PASSWORD = "fixture password 123";
// Real backups in a worker: seconds on Linux and macOS, longer on the Windows runners.
const TIMEOUT_MS = 180_000;
const homes: { dataDir: string; server: Server }[] = [];

/** The backup routes over an owned data folder, every request its local owner's. */
async function home(): Promise<{ dataDir: string; url: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-backup-transfer-"));
  const maintenance = new WorkspaceBackupMaintenance();
  const routes = createWorkspaceBackupRoutes({
    dataDir, appVersion: "0.1.71", restored: {},
    readBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    },
    authorized: () => true,
    status: () => ({ busy: maintenance.active, pendingRestore: maintenance.pendingRestore }),
    exclusive: (work, keepLocked) => maintenance.run(work, { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} }, keepLocked),
  });
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    if (!await routes(req, res, path, { kind: "local", scopes: ["admin", "client"] } as never)) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not listen");
  homes.push({ dataDir, server });
  return { dataDir, url: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  for (const { dataDir, server } of homes.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function settled<T extends { state: string }>(url: string): Promise<T> {
  for (;;) {
    const said = await (await fetch(url)).json() as T;
    if (said.state !== "running") return said;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const put = (url: string, id: string, offset: number, total: number, body: Uint8Array) =>
  fetch(`${url}/api/workspace-backup/uploads/${id}?offset=${offset}&total=${total}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body });

it("takes a backup from one server to another without one long request: ranges down, parts up, a job to open it", async () => {
  const source = await home(), destination = await home();
  mkdirSync(join(source.dataDir, "workspaces", "bot"), { recursive: true });
  for (let i = 0; i < 12; i++) writeFileSync(join(source.dataDir, "workspaces", "bot", `note-${i}.txt`), `note ${i}\n`.repeat(4_000));

  const job = `${source.url}/api/workspace-backup/export-jobs/${randomUUID()}`;
  expect((await fetch(job, json({ password: PASSWORD }))).status).toBe(202);
  const made = await settled<WorkspaceBackupExportStatus>(job);
  if (made.state !== "ready") throw new Error(JSON.stringify(made));
  const download = `${source.url}/api/workspace-backup/download/${made.id}`;

  // The whole file says it can be continued; a download cut after `cut` bytes asks for the rest and gets exactly that.
  const whole = await fetch(download);
  const bytes = Buffer.from(await whole.arrayBuffer());
  expect([whole.status, whole.headers.get("accept-ranges"), Number(whole.headers.get("content-length"))]).toEqual([200, "bytes", bytes.length]);
  const etag = whole.headers.get("etag")!, cut = Math.floor(bytes.length / 3);
  const rest = await fetch(download, { headers: { range: `bytes=${cut}-`, "if-range": etag } });
  expect([rest.status, rest.headers.get("content-range")]).toEqual([206, `bytes ${cut}-${bytes.length - 1}/${bytes.length}`]);
  expect(Buffer.from(await rest.arrayBuffer()).equals(bytes.subarray(cut))).toBe(true);
  const middle = await fetch(download, { headers: { range: "bytes=10-19" } });
  expect([middle.status, Buffer.from(await middle.arrayBuffer()).equals(bytes.subarray(10, 20))]).toEqual([206, true]);
  // A range for a file that is not this one any more gets the whole file; one past its end is refused.
  expect((await fetch(download, { headers: { range: `bytes=${cut}-`, "if-range": '"another"' } })).status).toBe(200);
  const past = await fetch(download, { headers: { range: `bytes=${bytes.length}-` } });
  expect([past.status, past.headers.get("content-range")]).toEqual([416, `bytes */${bytes.length}`]);

  // Up in three parts. A part out of turn, and one sent again after its answer was lost, are told where the upload stands.
  const id = randomUUID(), total = bytes.length, size = Math.ceil(total / 3);
  const uploads = `${destination.url}/api/workspace-backup/uploads/${id}`;
  expect((await fetch(uploads)).status).toBe(404);
  expect((await put(destination.url, id, size, total, bytes.subarray(size, 2 * size))).status).toBe(404);
  expect(await (await put(destination.url, id, 0, total, bytes.subarray(0, size))).json()).toEqual({ id, received: size, total, complete: false });
  const again = await put(destination.url, id, 0, total, bytes.subarray(0, size));
  expect([again.status, (await again.json() as { received: number }).received]).toEqual([409, size]);
  expect(await (await fetch(uploads)).json()).toEqual({ id, received: size, total, complete: false });
  // Not yet whole: nothing to open.
  expect((await fetch(`${destination.url}/api/workspace-backup/preview-jobs/${randomUUID()}`, json({ id, password: PASSWORD }))).status).toBe(404);
  expect((await put(destination.url, id, size, total, bytes.subarray(size, 2 * size))).status).toBe(200);
  expect(await (await put(destination.url, id, 2 * size, total, bytes.subarray(2 * size))).json()).toEqual({ id, received: total, total, complete: true });
  const resent = await put(destination.url, id, 2 * size, total, bytes.subarray(2 * size));
  expect([resent.status, (await resent.json() as { complete: boolean }).complete]).toEqual([200, true]);
  expect(statSync(join(destination.dataDir, ".backups", "uploads", `${id}.ombbackup`)).size).toBe(total);

  // A wrong password fails the job with words, and leaves the upload for another try.
  const wrong = `${destination.url}/api/workspace-backup/preview-jobs/${randomUUID()}`;
  expect((await fetch(wrong, json({ id, password: "not the password 123" }))).status).toBe(202);
  expect(await settled<WorkspaceBackupPreviewStatus>(wrong)).toMatchObject({ state: "failed", error: expect.stringMatching(/password is incorrect/u) });
  const check = `${destination.url}/api/workspace-backup/preview-jobs/${randomUUID()}`;
  expect((await fetch(check, json({ id, password: PASSWORD }))).status).toBe(202);
  // The same start sent again (its answer was lost) finds the job, and starts no second one.
  expect((await fetch(check, json({ id, password: PASSWORD }))).status).toBe(202);
  const opened = await settled<WorkspaceBackupPreviewStatus>(check);
  if (opened.state !== "ready") throw new Error(JSON.stringify(opened));
  expect(opened.summary.files).toBe(12);
  expect(readdirSync(join(destination.dataDir, ".backups", opened.id))).toContain("ready.json");
  expect(readdirSync(join(destination.dataDir, ".backups", "uploads"))).toEqual([]);
}, TIMEOUT_MS);

it("refuses a part that is too large, or an upload over the backup limit, before taking a byte", async () => {
  const { url } = await home();
  const big = await fetch(`${url}/api/workspace-backup/uploads/${randomUUID()}?offset=0&total=${MAX_UPLOAD_PART_BYTES * 4}`, {
    method: "PUT", headers: { "content-length": String(MAX_UPLOAD_PART_BYTES + 1) }, body: new Uint8Array(MAX_UPLOAD_PART_BYTES + 1),
  }).then((res) => res.status, () => 413);
  expect(big).toBe(413);
  expect((await put(url, randomUUID(), 0, 60 * 1024 ** 3, new Uint8Array(8))).status).toBe(413);
  expect((await put(url, randomUUID(), 0, 4, new Uint8Array(8))).status).toBe(413);
});

it("starts an upload over when the server started again while it was under way", async () => {
  const { url, dataDir } = await home(), id = randomUUID();
  // What the server before this one had taken of it; this one holds nothing under the id.
  mkdirSync(join(dataDir, ".backups", "uploads"), { recursive: true });
  writeFileSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`), "left behind, longer than the file");
  expect((await fetch(`${url}/api/workspace-backup/uploads/${id}`)).status).toBe(404);
  expect((await put(url, id, 4, 8, Buffer.from("5678"))).status).toBe(404);
  expect(await (await put(url, id, 0, 8, Buffer.from("1234"))).json()).toEqual({ id, received: 4, total: 8, complete: false });
  expect(await (await put(url, id, 4, 8, Buffer.from("5678"))).json()).toEqual({ id, received: 8, total: 8, complete: true });
  expect(readFileSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`), "utf8")).toBe("12345678");
});

it("says a full disk in words", () => {
  expect(noRoomText(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }))).toMatch(/ran out of room/u);
  expect(noRoomText(new Error("ENOSPC: no space left on device, write"))).toMatch(/twice the size/u);
  expect(noRoomText(new Error("The backup password is incorrect."))).toBeNull();
});
