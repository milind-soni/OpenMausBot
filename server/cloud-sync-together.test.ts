import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TOGETHER_BYTES, TOGETHER_FILES } from "../electron/cloud-sync-rules.mjs";
import { createCloudFilesService } from "../electron/cloud-sync.mjs";
import { SyncError, createCloudSync, type CloudSync } from "./cloud-sync.ts";
import type { SyncFolder } from "./cloud-sync-store.ts";
import { json, readBody } from "./harness/http.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createCloudSyncRoutes } from "./routes/cloud-sync.ts";
import { dispatchRoutes } from "./routes/table.ts";

const PC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const GB = 1024 ** 3;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const owner = { kind: "session", session: { id: "s1" }, via: "bearer", scopes: ["admin", "client"] } as unknown as RequestAuth;
let home: string, closing: Array<() => unknown>;

beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "omb-sync-together-"))); closing = []; });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closing.reverse()) await close();
  rmSync(home, { recursive: true, force: true });
});

type Entry = { path: string; text: string; base?: string | null; sha256?: string; size?: number };
const entryOf = ({ path, text, base = null, sha256 = sha(text), size = Buffer.byteLength(text) }: Entry) => ({ path, size, sha256, baseSha256: base });
const bodyOf = (entries: Entry[]) => Buffer.concat([Buffer.from(`${JSON.stringify(entries.map(entryOf))}\n`), ...entries.map(({ text }) => Buffer.from(text))]);
async function* stream(...chunks: Buffer[]) { yield* chunks; }

function service(name: string, freeBytes = () => 9 * GB) {
  const sync = createCloudSync({ dataDir: join(home, name), root: join(home, `${name}-synced`), now: () => 1_792_355_000_000, statfs: () => ({ totalBytes: 10 * GB, freeBytes: freeBytes() }) });
  closing.push(() => sync.close());
  return { sync, folder: sync.register({ computerId: PC, computerName: "PC", pcPath: "/project", name: "Project" }) };
}
async function alone(sync: CloudSync, folder: SyncFolder, entry: Entry) {
  try {
    const { uploadId } = sync.beginUpload(folder.id, entryOf(entry));
    await sync.writePart(uploadId, 0, stream(Buffer.from(entry.text)));
    return { status: 200, body: await sync.commit(uploadId) as unknown };
  } catch (error) {
    if (error instanceof SyncError) return { status: error.status, body: error.body as unknown };
    throw error;
  }
}
const together = async (sync: CloudSync, folder: SyncFolder, entries: Entry[]) => (await sync.uploadTogether(folder.id, stream(bodyOf(entries)))).results;
const openUploads = (name: string) => readdirSync(join(home, name, "sync", "uploads"));
const read = (folder: SyncFolder, path: string) => readFileSync(join(folder.cloudPath, ...path.split("/")), "utf8");
const withoutTimes = (value: unknown) => JSON.parse(JSON.stringify(value, (key, inner) => (key === "mtimeMs" ? undefined : inner))) as unknown;

it("answers each file exactly as its own calls would, and one refused file never holds back the others", async () => {
  let free = 9 * GB;
  const one = service("one", () => free), many = service("many", () => free);
  for (const { sync, folder } of [one, many]) await alone(sync, folder, { path: "edited.md", text: "a bot's edit" });
  for (const { folder } of [one, many]) mkdirSync(join(folder.cloudPath, "taken"));
  const entries: Entry[] = [
    { path: "first.md", text: "first" },
    { path: "../outside.md", text: "escape" },
    { path: "edited.md", text: "mine", base: sha("something older") },
    { path: "damaged.md", text: "changed while it was sent", sha256: sha("as it was read") },
    { path: "bad-hash.md", text: "x", sha256: "nope" },
    { path: "bad-base.md", text: "x", base: "nope" },
    { path: "empty.md", text: "" },
    { path: "deep/er/last.md", text: "last" },
    { path: "edited.md", text: "mine", base: sha("a bot's edit") },
  ];
  const expected = [];
  for (const entry of entries) expected.push(await alone(one.sync, one.folder, entry));
  const answers = await together(many.sync, many.folder, entries);
  expect(withoutTimes(answers)).toEqual(withoutTimes(expected));
  expect(answers.map((answer) => answer?.status)).toEqual([200, 400, 409, 422, 400, 400, 200, 200, 200]);
  const listed = async ({ sync, folder }: typeof one) => withoutTimes(await sync.files(folder.id));
  expect(await listed(many)).toEqual(await listed(one));
  expect(read(many.folder, "edited.md")).toBe("mine");
  expect(many.sync.trash().entries.map(({ path, size }) => ({ path, size }))).toEqual([{ path: "edited.md", size: "a bot's edit".length }]);
  if (process.platform !== "win32") expect(statSync(join(many.folder.cloudPath, "first.md")).mode & 0o777).toBe(0o444);
  expect(openUploads("many")).toEqual([]);

  free = 2 * GB + 5;
  const full = [{ path: "fits.md", text: "12345" }, { path: "too-big.md", text: "123456" }];
  expect(await together(many.sync, many.folder, full)).toEqual([await alone(one.sync, one.folder, full[0]!), await alone(one.sync, one.folder, full[1]!)]);
  expect(read(many.folder, "fits.md")).toBe("12345");
});

it("refuses a body that is malformed or past its bounds before any file lands", async () => {
  const { sync, folder } = service("bounds");
  const good = { path: "a.md", text: "a" };
  const refused = async (...chunks: Buffer[]) => (await sync.uploadTogether(folder.id, stream(...chunks)).catch((error: unknown) => error) as SyncError).status;
  expect(await refused(Buffer.from("no list at all"))).toBe(400);
  expect(await refused(Buffer.from("{}\n"))).toBe(400);
  expect(await refused(Buffer.from("[null]\n"))).toBe(400);
  expect(await refused(bodyOf([good]).subarray(0, -1))).toBe(400);
  expect(await refused(bodyOf([good]), Buffer.from("more"))).toBe(400);
  expect(await refused(bodyOf([{ ...good, size: -1 }]))).toBe(400);
  expect(await refused(bodyOf(Array.from({ length: TOGETHER_FILES + 1 }, (_, n) => ({ path: `${n}.md`, text: "" }))))).toBe(400);
  expect(await refused(bodyOf([{ path: "a.md", text: "a".repeat(TOGETHER_BYTES + 1) }]))).toBe(413);
  expect(await refused(...Array.from({ length: 9 }, () => Buffer.alloc(TOGETHER_BYTES / 2, 32)))).toBe(413);
  await expect(sync.uploadTogether("nope", stream(bodyOf([good])))).rejects.toMatchObject({ status: 404 });
  rmSync(folder.cloudPath, { recursive: true });
  await expect(sync.uploadTogether(folder.id, stream(bodyOf([good])))).rejects.toMatchObject({ status: 410 });
  mkdirSync(folder.cloudPath);
  expect(await sync.files(folder.id)).toEqual([]);
  expect(openUploads("bounds")).toEqual([]);
});

it("stops reading a body once it is past what a request may hold", async () => {
  const { sync, folder } = service("endless");
  const piece = Buffer.alloc(64 * 1024, 32);
  let given = 0, stopped = false;
  const endless = async function* () {
    try { for (;;) { given += piece.length; yield piece; } } finally { stopped = true; }
  };
  await expect(sync.uploadTogether(folder.id, endless())).rejects.toMatchObject({ status: 413 });
  expect(stopped).toBe(true);
  expect(given).toBeLessThan(5 * TOGETHER_BYTES);
});

it.each([
  { how: "sharing stops", status: 404, end: ({ sync, folder }: ReturnType<typeof service>) => sync.unregister(folder.id, false) },
  { how: "the folder is removed", status: 410, end: ({ folder }: ReturnType<typeof service>) => rmSync(folder.cloudPath, { recursive: true }) },
])("lands no further file once $how while the request is worked through", async ({ how, status, end }) => {
  let begun = 0, ending: unknown;
  const c = service(how, () => {
    if (++begun === 2) ending = end(c);
    return 9 * GB;
  });
  const answers = await together(c.sync, c.folder, ["a.md", "b.md", "c.md", "d.md"].map((path) => ({ path, text: path })));
  await ending;
  expect(answers[0]?.status).toBe(200);
  expect(answers.slice(2).map((answer) => answer?.status)).toEqual([status, status]);
  expect(begun).toBe(2);
  expect(existsSync(c.folder.cloudPath) ? readdirSync(c.folder.cloudPath) : []).toEqual([]);
});

it("leaves a file the disk failed on to its own calls, which resume it, and lands the rest", async () => {
  const { sync, folder } = service("disk");
  const { current } = sync.store;
  vi.spyOn(sync.store, "current").mockImplementation(async function (this: CloudSync["store"], target, path) {
    if (path === "b.md") throw Object.assign(new Error("i/o error"), { code: "EIO" });
    return current.call(this, target, path);
  });
  const entries = ["a.md", "b.md", "c.md"].map((path) => ({ path, text: path }));
  expect((await together(sync, folder, entries)).map((answer) => answer?.status ?? null)).toEqual([200, null, 200]);
  vi.restoreAllMocks();
  expect((await sync.files(folder.id)).map((file) => file.path)).toEqual(["a.md", "c.md"]);
  expect(sync.beginUpload(folder.id, entryOf(entries[1]!)).received).toBe(4);
  expect((await together(sync, folder, [entries[1]!]))[0]?.status).toBe(200);
  expect(openUploads("disk")).toEqual([]);
});

it("leaves a file another request is still writing to its own calls, which can resume it", async () => {
  const { sync, folder } = service("writing");
  const entry = { path: "a.md", text: "half and half" };
  const { uploadId } = sync.beginUpload(folder.id, entryOf(entry));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const first = sync.writePart(uploadId, 0, (async function* () { yield Buffer.from("half "); await held; })());
  const { beginUpload } = sync;
  vi.spyOn(sync, "beginUpload").mockImplementationOnce((...args) => { const begun = beginUpload(...args); release(); return begun; });
  const answers = await together(sync, folder, [entry, { path: "b.md", text: "b" }]);
  expect(await first).toEqual({ received: 5 });
  expect(answers.map((answer) => answer?.status ?? null)).toEqual([null, 200]);
  await sync.writePart(uploadId, 5, stream(Buffer.from("and half")));
  expect(await sync.commit(uploadId)).toEqual({ sha256: sha("half and half") });
});

it("after a restart mid-file, carries on with what that upload had received", async () => {
  const before = service("restart");
  const { uploadId } = before.sync.beginUpload(before.folder.id, entryOf({ path: "a.md", text: "half and half" }));
  await before.sync.writePart(uploadId, 0, stream(Buffer.from("half ")));
  before.sync.close();
  closing = [];
  const after = service("restart");
  expect(await after.sync.files(after.folder.id)).toEqual([]);
  expect((await together(after.sync, after.folder, [{ path: "a.md", text: "half and half" }]))[0]?.status).toBe(200);
  expect(read(after.folder, "a.md")).toBe("half and half");
  expect(openUploads("restart")).toEqual([]);
});

type Send = (url: string, init: RequestInit) => Promise<Response>;
/** The desktop's own Files service over HTTP to the real routes. */
async function cloud({ older = false, freeBytes = 9 * GB, eachFile = () => {} }: { older?: boolean; freeBytes?: number; eachFile?: () => void } = {}) {
  const routes = createCloudSyncRoutes({ dataDir: join(home, "cloud"), root: join(home, "Synced"), cloudHome: () => true, statfs: () => { eachFile(); return { totalBytes: 10 * GB, freeBytes }; } });
  let auth = owner;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (older && url.pathname.endsWith("/together")) { json(res, 404, { error: "no route" }); return; }
    const answer: typeof json = (target, status, body) => json(target, status, older && url.pathname === "/api/sync" ? { ...body as object, together: undefined } : body);
    try { await dispatchRoutes([routes], { req, res, url, path: url.pathname, method: req.method!, auth, json: answer, readBody }); } catch { res.destroy(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); routes.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const calls: string[] = [], pc = join(home, "pc"), local = join(pc, "Project"), cloudPath = join(home, "Synced", "PC", "Project");
  mkdirSync(local, { recursive: true });
  let send: Send = fetch;
  const service = createCloudFilesService({
    settingsFile: join(pc, "user", "settings.json"), stateFile: join(pc, "user", "state.db"), documentsDir: join(pc, "Documents"), localDataDir: join(pc, ".openmausbot"), homeDir: pc,
    hostname: "PC", cloudOrigin: () => origin, trashItem: async () => {}, markDownloaded: async () => {}, watch: () => () => {},
    fetch: (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${new URL(url).pathname.split("/").at(-1)}`);
      return send(url, init);
    },
  });
  closing.push(() => service.close());
  const shared = () => ({ ...service.state().shared[0]!, phase: service.state().phase });
  return {
    routes, server, folder: { cloudPath } as SyncFolder, origin, calls, shared,
    as: (next: RequestAuth) => { auth = next; },
    write(path: string, text: string) {
      const file = join(local, ...path.split("/"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      utimesSync(file, 1_792_000_000, 1_792_000_000);
    },
    remove(path: string) { rmSync(join(local, ...path.split("/"))); },
    intercept(next: Send) { send = next; },
    async unshare() { await service.stopSharing(service.state().shared[0]!.id); await service.pass(); },
    async pass() {
      calls.length = 0;
      await (service.state().shared.length ? service.pass() : service.share(local));
      return shared();
    },
  };
}
const counted = (calls: string[]) => Object.fromEntries([...new Set(calls)].sort().map((call) => [call, calls.filter((other) => other === call).length]));
const isTogether = (url: string) => url.endsWith("/together");

it("sends 150 small files in 3 requests and a large one on its own, and a second pass sends nothing", async () => {
  const c = await cloud();
  for (let n = 0; n < 150; n++) c.write(`src/${n % 7}/${n}.ts`, `file ${n}`);
  c.write("video.bin", "v".repeat(300 * 1024));
  expect(await c.pass()).toMatchObject({ status: "synced", files: 151, done: 151, problem: null });
  expect(c.calls.filter((call) => call === "POST together")).toHaveLength(3);
  expect(counted(c.calls)).toMatchObject({ "GET files": 1, "POST commit": 1, "POST uploads": 1 });
  for (let n = 0; n < 150; n++) expect(read(c.folder, `src/${n % 7}/${n}.ts`)).toBe(`file ${n}`);
  expect(await c.pass()).toMatchObject({ status: "synced", done: 151 });
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1 });
});

it("uses today's calls with a Cloud that does not offer it", async () => {
  const c = await cloud({ older: true });
  for (let n = 0; n < 5; n++) c.write(`${n}.md`, `file ${n}`);
  expect(await c.pass()).toMatchObject({ status: "synced", done: 5 });
  expect(c.calls.filter((call) => call === "POST together")).toEqual([]);
  expect(counted(c.calls)).toMatchObject({ "POST commit": 5, "POST uploads": 5 });
});

it("falls back to today's calls when the request itself is refused, not understood or timed out, trying it again only in the next pass", async () => {
  const c = await cloud();
  const refusals: Array<() => Promise<Response>> = [
    async () => new Response("too big for this proxy", { status: 413 }),
    async () => new Response("blocked by a proxy", { status: 403 }),
    async () => new Response("<html>hello</html>", { status: 200 }),
    async () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
  ];
  for (const [round, refuse] of refusals.entries()) {
    c.intercept((url, init) => (isTogether(url) ? refuse() : fetch(url, init)));
    for (let n = 0; n < 70; n++) c.write(`${round}/${n}.md`, `round ${round} file ${n}`);
    expect(await c.pass()).toMatchObject({ status: "synced", done: 70 * (round + 1), problem: null });
    expect(c.calls.filter((call) => call === "POST together").length).toBeLessThanOrEqual(2);
    expect(c.calls.filter((call) => call === "POST commit")).toHaveLength(70);
  }
  c.intercept(fetch);
  for (let n = 0; n < 5; n++) c.write(`later/${n}.md`, `later file ${n}`);
  expect(await c.pass()).toMatchObject({ status: "synced", done: 285, problem: null });
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1, "POST together": 1 });
});

it("a connection lost mid-request leaves nothing half written, and the next pass sends only what is missing", async () => {
  const c = await cloud();
  for (let n = 0; n < 150; n++) c.write(`${n}.md`, `file ${n}`);
  let requests = 0;
  c.intercept(async (url, init) => {
    if (!isTogether(url) || ++requests !== 2) return fetch(url, init);
    const whole = init!.body as unknown as Buffer;
    const cut = new AbortController();
    const half = async function* () { yield whole.subarray(0, whole.length / 2); cut.abort(); };
    await fetch(url, { ...init, signal: cut.signal, body: half(), duplex: "half" } as unknown as RequestInit).catch(() => {});
    throw new TypeError("fetch failed");
  });
  expect(await c.pass()).toMatchObject({ phase: "offline" });
  const landed = readdirSync(c.folder.cloudPath).length;
  expect(landed).toBeGreaterThan(0);
  expect(landed).toBeLessThan(150);
  expect(openUploads("cloud")).toEqual([]);
  c.intercept(async (url, init) => {
    if (isTogether(url)) requests += JSON.parse((init!.body as unknown as Buffer).toString().split("\n")[0]!).length;
    return fetch(url, init);
  });
  requests = 0;
  expect(await c.pass()).toMatchObject({ status: "synced", done: 150 });
  expect(requests).toBe(150 - landed);
  expect(readdirSync(c.folder.cloudPath)).toHaveLength(150);
});

it("starts no further file once the desktop's connection is gone", async () => {
  let drop = () => {};
  const c = await cloud({ eachFile: () => drop() });
  const { id } = await c.pass();
  let files = 0;
  const ended = new Promise<void>((resolve) => { drop = () => { if (++files === 2) { c.server.closeAllConnections(); resolve(); } }; });
  const entries = ["a.md", "b.md", "c.md", "d.md"].map((path) => ({ path, text: path }));
  await expect(fetch(`${c.origin}/api/sync/folders/${id}/together`, { method: "POST", body: bodyOf(entries) })).rejects.toThrow("fetch failed");
  await ended;
  drop = () => {};
  expect((await fetch(`${c.origin}/api/sync/folders/${id}/together`, { method: "POST", body: bodyOf(entries.slice(3)) })).status).toBe(200);
  expect(readdirSync(c.folder.cloudPath)).toEqual(["a.md", "b.md", "d.md"]);
  expect(files).toBe(2);
});

it("an answer lost after the files landed sends nothing twice", async () => {
  const c = await cloud();
  for (let n = 0; n < 10; n++) c.write(`${n}.md`, `file ${n}`);
  c.intercept(async (url, init) => {
    const response = await fetch(url, init);
    if (isTogether(url)) throw new TypeError("fetch failed");
    return response;
  });
  expect(await c.pass()).toMatchObject({ phase: "offline" });
  c.intercept(fetch);
  expect(await c.pass()).toMatchObject({ status: "synced", done: 10 });
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1 });
});

it.each([
  { way: "together", older: false, gone: ["a.md", "empty.md"], changed: ["changed.md", "changed just before.md"] },
  { way: "alone", older: true, gone: ["a.md"], changed: ["changed.md"] },
])("after a lost answer, files deleted here go to My Cloud's trash, but not one a bot changed (sent $way)", async ({ older, gone, changed }) => {
  const c = await cloud({ older });
  c.write("stays.md", "stays");
  await c.pass();
  for (const name of [...gone, ...changed]) c.write(name, name === "empty.md" ? "" : `mine ${name}`);
  c.intercept(async (url, init) => {
    const response = await fetch(url, init);
    if (isTogether(url) || url.endsWith("/commit")) throw new TypeError("fetch failed");
    return response;
  });
  expect(await c.pass()).toMatchObject({ phase: "offline" });
  expect(readdirSync(c.folder.cloudPath).sort()).toEqual(["stays.md", ...gone, ...changed].sort());
  for (const name of [...gone, ...changed]) c.remove(name);
  const change = (name: string) => { rmSync(join(c.folder.cloudPath, name)); writeFileSync(join(c.folder.cloudPath, name), "a bot's edit"); };
  change("changed.md");
  c.intercept((url, init) => {
    if (url.endsWith("/ops") && String(init.body).includes("changed just before.md")) change("changed just before.md");
    return fetch(url, init);
  });
  expect(await c.pass()).toMatchObject({ status: "synced", files: 1, pendingDeletes: 0 });
  expect(await c.pass()).toMatchObject({ status: "synced" });
  expect(readdirSync(c.folder.cloudPath).sort()).toEqual(["stays.md", ...changed].sort());
  const trash = await (await fetch(`${c.origin}/api/sync/trash`)).json() as { entries: Array<{ path: string }> };
  expect(trash.entries.map((entry) => entry.path).sort()).toEqual(gone);
});

it("a bot's later file with the same name and content stays when the request never arrived, and so does one in a folder shared again", async () => {
  const c = await cloud();
  c.write("stays.md", "stays");
  await c.pass();
  c.write("a.md", "same");
  c.intercept((url, init) => { if (isTogether(url)) throw new TypeError("fetch failed"); return fetch(url, init); });
  expect(await c.pass()).toMatchObject({ phase: "offline" });
  c.remove("a.md");
  const byBot = join(c.folder.cloudPath, "a.md"), tomorrow = Date.now() / 1000 + 86_400;
  writeFileSync(byBot, "same");
  utimesSync(byBot, tomorrow, tomorrow);
  c.intercept(fetch);
  expect(await c.pass()).toMatchObject({ status: "synced" });
  expect(readFileSync(byBot, "utf8")).toBe("same");

  c.write("b.md", "b");
  c.intercept(async (url, init) => { const response = await fetch(url, init); if (isTogether(url)) throw new TypeError("fetch failed"); return response; });
  expect(await c.pass()).toMatchObject({ phase: "offline" });
  c.intercept(fetch);
  await c.unshare();
  c.remove("b.md");
  await c.pass();
  const { folders: [again] } = await (await fetch(`${c.origin}/api/sync`)).json() as { folders: SyncFolder[] };
  writeFileSync(join(again!.cloudPath, "b.md"), "b");
  expect(await c.pass()).toMatchObject({ status: "synced" });
  expect(read(again!, "b.md")).toBe("b");
});

it("an answer that breaks off while it is read stops neither the folder's other files nor its deletes", async () => {
  const c = await cloud();
  c.write("old.md", "old");
  await c.pass();
  c.remove("old.md");
  for (let n = 0; n < 200; n++) c.write(`${n}.md`, `file ${n}`);
  c.write("video.bin", "v".repeat(300 * 1024));
  let together = 0;
  c.intercept(async (url, init) => {
    const response = await fetch(url, init);
    if (!isTogether(url)) return response;
    together += 1;
    await response.arrayBuffer();
    return new Response(new ReadableStream({ start(answer) { answer.enqueue(Buffer.from('{"results":[')); answer.error(new TypeError("terminated")); } }));
  });
  expect(await c.pass()).toMatchObject({ phase: "idle", status: "synced", files: 201, done: 201, problem: null });
  expect(together, "only the two already under way").toBeLessThanOrEqual(2);
  expect(readdirSync(c.folder.cloudPath)).toHaveLength(201);
  expect(existsSync(join(c.folder.cloudPath, "old.md"))).toBe(false);
});

it("a bot's edit since the listing is replaced and kept in the trash; a file that keeps failing is the only problem", async () => {
  const c = await cloud();
  for (const path of ["a.md", "b.md", "c.md"]) c.write(path, `mine ${path}`);
  c.intercept(async (url, init) => {
    if (isTogether(url) && c.calls.filter((call) => call === "POST together").length === 1) writeFileSync(join(c.folder.cloudPath, "b.md"), "a bot's edit");
    return fetch(url, init);
  });
  expect(await c.pass()).toMatchObject({ status: "synced", done: 3 });
  expect(read(c.folder, "b.md")).toBe("mine b.md");
  c.intercept(fetch);
  const trash = await (await fetch(`${c.origin}/api/sync/trash`)).json() as { entries: Array<{ path: string }> };
  expect(trash.entries.map((entry) => entry.path)).toEqual(["b.md"]);

  c.write("bad.md", "bad");
  c.write("good.md", "good");
  c.intercept(async (url, init) => {
    if (!isTogether(url)) return fetch(url, init);
    // The file changes, at the same size, between this computer's scan and its sending.
    const body = Buffer.from(init!.body as unknown as Buffer);
    body.set(Buffer.from("BAD"), body.indexOf("\n") + 1);
    return fetch(url, { ...init, body });
  });
  for (const problem of [null, null, "bad.md: the file's bytes do not match its hash"]) {
    expect(await c.pass()).toMatchObject({ done: 4, files: 5, status: problem ? "problem" : "copying", problem });
  }
  expect(read(c.folder, "good.md")).toBe("good");
});

it("a full Cloud leaves the rest waiting without sending their content", async () => {
  const c = await cloud({ freeBytes: 2 * GB + 10 });
  c.write("small.md", "12345");
  for (let n = 0; n < 20; n++) c.write(`${n}.md`, `longer than the room ${n}`);
  const result = await c.pass();
  expect(result).toMatchObject({ status: "waiting", done: 1 });
  expect(result.waitingBytes).toBe(10 * "longer than the room 0".length + 10 * "longer than the room 10".length);
  expect(counted(c.calls)).toMatchObject({ "POST together": 1, "POST uploads": 20 });
  expect(c.calls).not.toContain("POST commit");
});

it("is the owner's only, and a folder the session may not see is not there", async () => {
  const c = await cloud();
  const { id } = await c.pass();
  const post = () => fetch(`${c.origin}/api/sync/folders/${id}/together`, { method: "POST", body: bodyOf([{ path: "a.md", text: "a" }]) }).then((response) => response.status);
  c.as({ ...owner, scopes: ["client"] } as unknown as RequestAuth);
  expect(await post()).toBe(403);
  c.as(owner);
  c.routes.showFolders(() => () => false);
  expect(await post()).toBe(404);
  expect(readdirSync(c.folder.cloudPath)).toEqual([]);
  c.routes.showFolders(() => () => true);
  expect(await post()).toBe(200);
});
