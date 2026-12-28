// A real encrypted backup through the routes a large one takes: made by a job, downloaded in ranges, uploaded in parts,
// opened by a job in the worker. Nothing here is mocked.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceBackupExportStatus, WorkspaceBackupPreviewStatus } from "../shared/workspace-backup.ts";
import { createWorkspaceBackupRoutes } from "./workspace-backup-http.ts";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";
import { diskErrorText, MAX_UPLOAD_PART_BYTES, NO_ROOM_TEXT, noRoomText, writeUploadPart } from "./workspace-backup-transfer.ts";

const PASSWORD = "fixture password 123";
// Real backups in a worker: seconds on Linux and macOS, longer on the Windows runners.
const TIMEOUT_MS = 180_000;
const homes: { dataDir: string; server: Server }[] = [];

type Extra = Partial<Parameters<typeof createWorkspaceBackupRoutes>[0]>;
/** The backup routes over an owned data folder (`dataDir`, or a new one), every request its local owner's; `extra` adds
 * options such as the room the disk says it has. */
async function home(extra: Extra = {}, dataDir = mkdtempSync(join(tmpdir(), "omb-backup-transfer-"))): Promise<{ dataDir: string; url: string }> {
  const maintenance = new WorkspaceBackupMaintenance();
  const routes = createWorkspaceBackupRoutes({
    ...extra,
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

const uploadsOf = (dataDir: string) => (existsSync(join(dataDir, ".backups", "uploads")) ? readdirSync(join(dataDir, ".backups", "uploads")) : []);
const held = async (url: string, id: string) => (await fetch(`${url}/api/workspace-backup/uploads/${id}`)).status;
const cancel = (url: string, id: string) => fetch(`${url}/api/workspace-backup/uploads/${id}`, { method: "DELETE" });
/** A part whose body is sent by hand: `send` writes some of it, `cut` drops the connection, `end` finishes it. */
function slowPart(url: string, id: string, offset: number, total: number, length: number) {
  const sent = request(`${url}/api/workspace-backup/uploads/${id}?offset=${offset}&total=${total}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(length) } });
  const answer = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    sent.on("error", reject);
    sent.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }));
    });
  });
  answer.catch(() => {});
  return { answer, send: (bytes: Uint8Array) => new Promise<void>((resolve) => sent.write(bytes, () => resolve())), end: (bytes?: Uint8Array) => { sent.end(bytes); }, cut: () => { sent.destroy(); } };
}
/** The real writer of a part, which says when a part has reached it. */
function watchedWriter() {
  let entered: () => void = () => {};
  const next = () => new Promise<void>((resolve) => { entered = resolve; });
  const write: typeof writeUploadPart = (...args) => { entered(); return writeUploadPart(...args); };
  return { write, next };
}

it("keeps nothing of an upload once a part fails for a reason another try does not cure, and frees the disk it filled", async () => {
  // The disk fills while the second part is written: what the system then says of the file, after bytes of it landed.
  let full = false;
  const { url, dataDir } = await home({ writeUploadPart: async (req, file, offset, length, stop) => {
    await writeUploadPart(req, file, offset, length, stop);
    if (full) throw Object.assign(new Error(`ENOSPC: no space left on device, write '${file}'`), { code: "ENOSPC", errno: -28, syscall: "write" });
  } });
  const id = randomUUID(), bytes = Buffer.alloc(3_000, 7);
  expect((await put(url, id, 0, 3_000, bytes.subarray(0, 1_000))).status).toBe(200);
  expect(statSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`)).size).toBe(1_000);
  full = true;
  const refused = await put(url, id, 1_000, 3_000, bytes.subarray(1_000, 2_000));
  const said = await refused.text();
  expect([refused.status, JSON.parse(said)]).toEqual([400, { error: NO_ROOM_TEXT }]);
  expect(said).not.toContain(dataDir);
  // The file that filled the disk is gone at once, and the upload with it: nothing waits for an hour to pass.
  expect(uploadsOf(dataDir)).toEqual([]);
  expect(await held(url, id)).toBe(404);
  expect((await put(url, id, 2_000, 3_000, bytes.subarray(2_000))).status).toBe(404);
  // Room again: the same file goes up from its first byte.
  full = false;
  for (const offset of [0, 1_000, 2_000]) expect((await put(url, id, offset, 3_000, bytes.subarray(offset, offset + 1_000))).status).toBe(200);
  expect(readFileSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`)).equals(bytes)).toBe(true);
});

it("answers a file the system can't write in words that name no path on the server, and forgets the upload", async () => {
  const { url, dataDir } = await home(), id = randomUUID();
  expect((await put(url, id, 0, 8, Buffer.from("1234"))).status).toBe(200);
  // Its file is gone from under it (nothing is mocked: the system's own refusal to open it).
  rmSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`));
  const refused = await put(url, id, 4, 8, Buffer.from("5678"));
  const said = await refused.text();
  expect([refused.status, JSON.parse(said)]).toEqual([400, { error: "The server could not read or write the backup's files. Try again." }]);
  expect(said).not.toMatch(/ENOENT|\.backups|uploads/u);
  expect(said).not.toContain(dataDir);
  expect(await held(url, id)).toBe(404);
  expect(diskErrorText(new Error("The backup password is incorrect."))).toBeNull();
  expect(diskErrorText(Object.assign(new Error("EDQUOT: disk quota exceeded, write"), { code: "EDQUOT", syscall: "write" }))).toBe(NO_ROOM_TEXT);
});

it("keeps an upload whose part only stopped arriving, for the part to be sent again", async () => {
  const writer = watchedWriter();
  const { url, dataDir } = await home({ writeUploadPart: writer.write }), id = randomUUID();
  expect((await put(url, id, 0, 12, Buffer.from("1234"))).status).toBe(200);
  const reached = writer.next(), part = slowPart(url, id, 4, 12, 4);
  await part.send(Buffer.from("56"));
  await reached;
  part.cut();
  // Once the server has seen the cut, the same part is taken again, over what arrived of it.
  await expect.poll(async () => (await put(url, id, 4, 12, Buffer.from("abcd"))).status, { timeout: 30_000 }).toBe(200);
  expect(await (await put(url, id, 8, 12, Buffer.from("9012"))).json()).toEqual({ id, received: 12, total: 12, complete: true });
  expect(readFileSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`), "utf8")).toBe("1234abcd9012");
});

it("refuses an upload the disk has no room to keep and open, on its first part and before a byte is kept", async () => {
  let free: number | null = 3_000 - 1;
  const { url, dataDir } = await home({ freeBytes: () => free }), id = randomUUID();
  const refused = await put(url, id, 0, 1_000, Buffer.alloc(400));
  expect([refused.status, await refused.json()]).toEqual([413, { error: NO_ROOM_TEXT }]);
  expect(uploadsOf(dataDir)).toEqual([]);
  expect(await held(url, id)).toBe(404);
  // The single-request upload likewise.
  const single = await fetch(`${url}/api/workspace-backup/upload`, { method: "POST", body: Buffer.alloc(1_000) });
  expect([single.status, await single.json()]).toEqual([413, { error: NO_ROOM_TEXT }]);
  expect(uploadsOf(dataDir)).toEqual([]);
  // Room for the file, what it holds and that unpacked: taken. So is one on a disk that does not say what it has.
  free = 3_000;
  expect((await put(url, id, 0, 1_000, Buffer.alloc(400))).status).toBe(200);
  expect((await cancel(url, id)).status).toBe(200);
  free = null;
  expect((await put(url, randomUUID(), 0, 1_000, Buffer.alloc(400))).status).toBe(200);
});

it("cancels an upload when its sender says so: its file is gone, also while a part of it is being written", async () => {
  const writer = watchedWriter();
  const { url, dataDir } = await home({ writeUploadPart: writer.write }), id = randomUUID();
  // Nothing held under an id: a cancel of it is answered all the same (it may be sent twice).
  expect((await cancel(url, id)).status).toBe(200);
  expect((await put(url, id, 0, 12, Buffer.from("1234"))).status).toBe(200);
  expect([(await cancel(url, id)).status, await held(url, id), uploadsOf(dataDir)]).toEqual([200, 404, []]);
  expect((await cancel(url, id)).status).toBe(200);
  // Whole, waiting to be opened: cancelled the same way.
  expect(await (await put(url, id, 0, 4, Buffer.from("1234"))).json()).toMatchObject({ complete: true });
  expect([(await cancel(url, id)).status, await held(url, id), uploadsOf(dataDir)]).toEqual([200, 404, []]);
  expect((await fetch(`${url}/api/workspace-backup/preview-jobs/${randomUUID()}`, json({ id, password: PASSWORD }))).status).toBe(404);

  // A part on its way when the cancel arrives: the part is refused, and nothing of the upload stays.
  expect((await put(url, id, 0, 12, Buffer.from("1234"))).status).toBe(200);
  const reached = writer.next(), part = slowPart(url, id, 4, 12, 4);
  await part.send(Buffer.from("56"));
  await reached;
  expect((await cancel(url, id)).status).toBe(200);
  expect(await held(url, id)).toBe(404);
  part.end(Buffer.from("78"));
  await part.answer.then((answer) => expect(answer.status).toBeGreaterThanOrEqual(400), () => {});
  await expect.poll(() => uploadsOf(dataDir), { timeout: 30_000 }).toEqual([]);
});

it("removes what is left of an upload on a timer, with no request to prompt it, and at once after a restart", async () => {
  const { url, dataDir } = await home({ uploadIdleMs: 1, sweepMs: 20 }), id = randomUUID();
  expect((await put(url, id, 0, 8, Buffer.from("1234"))).status).toBe(200);
  // Left alone: no request is made of the server until the file is gone.
  await expect.poll(() => uploadsOf(dataDir), { timeout: 30_000 }).toEqual([]);
  expect(await held(url, id)).toBe(404);
  // A file the timer finds that nothing holds (its upload ended while it could not be removed) goes too; others stay.
  writeFileSync(join(dataDir, ".backups", "uploads", `${randomUUID()}.ombbackup`), "left behind");
  writeFileSync(join(dataDir, ".backups", "uploads", "notes.txt"), "not an upload");
  await expect.poll(() => uploadsOf(dataDir), { timeout: 30_000 }).toEqual(["notes.txt"]);

  // What a server before this one was sent is held by nobody: removed as this one starts, however new it is.
  const left = mkdtempSync(join(tmpdir(), "omb-backup-transfer-"));
  mkdirSync(join(left, ".backups", "uploads"), { recursive: true });
  writeFileSync(join(left, ".backups", "uploads", `${randomUUID()}.ombbackup`), "left behind a moment ago");
  writeFileSync(join(left, ".backups", "uploads", "notes.txt"), "not an upload");
  await home({}, left);
  expect(uploadsOf(left)).toEqual(["notes.txt"]);
});

it("makes a second upload from the same owner wait for the first, and takes neither from under the other", async () => {
  const { url, dataDir } = await home(), first = randomUUID(), second = randomUUID();
  const clock = vi.spyOn(Date, "now");
  try {
    const started = Date.now(), minutes = (count: number) => started + count * 60_000;
    clock.mockReturnValue(started);
    expect((await put(url, first, 0, 8, Buffer.from("1234"))).status).toBe(200);
    // Settings and the app bringing a Cloud home are one owner on this computer: the later one is told, in words.
    const refused = await put(url, second, 0, 8, Buffer.from("abcd"));
    expect([refused.status, await refused.json()]).toEqual([409, { error: "Another backup is being uploaded here. Wait for it to finish, then try again." }]);
    const single = await fetch(`${url}/api/workspace-backup/upload`, { method: "POST", body: Buffer.from("abcdefgh") });
    expect(single.status).toBe(409);
    expect([await held(url, second), uploadsOf(dataDir)]).toEqual([404, [`${first}.ombbackup`]]);
    // The first goes on, whole and its own.
    clock.mockReturnValue(minutes(1));
    expect(await (await put(url, first, 4, 8, Buffer.from("5678"))).json()).toEqual({ id: first, received: 8, total: 8, complete: true });
    // Whole a moment ago, its check about to be asked for: still not replaced.
    expect((await put(url, second, 0, 8, Buffer.from("abcd"))).status).toBe(409);
    expect(readFileSync(join(dataDir, ".backups", "uploads", `${first}.ombbackup`), "utf8")).toBe("12345678");
    // Quiet for minutes (a closed tab, a password not typed again): it gives way, as it always did.
    clock.mockReturnValue(minutes(4));
    expect((await put(url, second, 0, 8, Buffer.from("abcd"))).status).toBe(200);
    expect([await held(url, first), uploadsOf(dataDir)]).toEqual([404, [`${second}.ombbackup`]]);
    // An upload left part-way gives way after the same quiet, and not before.
    const third = randomUUID();
    clock.mockReturnValue(minutes(5));
    expect((await put(url, third, 0, 8, Buffer.from("wxyz"))).status).toBe(409);
    clock.mockReturnValue(minutes(7));
    expect((await put(url, third, 0, 8, Buffer.from("wxyz"))).status).toBe(200);
    expect(uploadsOf(dataDir)).toEqual([`${third}.ombbackup`]);
  } finally { clock.mockRestore(); }
});

it("takes one try of a part at a time: a second try that arrives while the first is being written is told to wait", async () => {
  const writer = watchedWriter();
  const { url, dataDir } = await home({ writeUploadPart: writer.write }), id = randomUUID();
  expect((await put(url, id, 0, 8, Buffer.from("1234"))).status).toBe(200);
  const reached = writer.next(), part = slowPart(url, id, 4, 8, 4);
  await part.send(Buffer.from("56"));
  await reached;
  // The same part again, with other bytes, while the first try is half written: not written, and told where it stands.
  const again = await put(url, id, 4, 8, Buffer.from("abcd"));
  expect([again.status, await again.json()]).toEqual([409, { id, received: 4, total: 8, complete: false, error: "This part of the upload was not the next one." }]);
  part.end(Buffer.from("78"));
  expect(await part.answer).toEqual({ status: 200, body: { id, received: 8, total: 8, complete: true } });
  expect(readFileSync(join(dataDir, ".backups", "uploads", `${id}.ombbackup`), "utf8")).toBe("12345678");
});

it("says a full disk in words", () => {
  expect(noRoomText(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }))).toMatch(/ran out of room/u);
  expect(noRoomText(new Error("ENOSPC: no space left on device, write"))).toMatch(/twice the size/u);
  expect(noRoomText(new Error("The backup password is incorrect."))).toBeNull();
});
