import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TOGETHER_BYTES, TOGETHER_FILES, TOGETHER_FILE_BYTES } from "../electron/cloud-sync-rules.mjs";
import { createCloudFilesService } from "../electron/cloud-sync.mjs";
import { createCloudSync, type CloudSync } from "./cloud-sync.ts";
import { json, readBody } from "./harness/http.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createCloudSyncRoutes } from "./routes/cloud-sync.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const disk = vi.hoisted(() => ({ opened: (_file: string): unknown => undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => { disk.opened(String(args[0])); return fs.open(...args); } };
});

const GB = 1024 ** 3;
const BOT = "bot-owl-thread1";
const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const owner = { kind: "session", session: { id: "s1" }, via: "bearer", scopes: ["admin", "client"] } as unknown as RequestAuth;
let home: string, dataDir: string, made: string, closing: Array<() => unknown>;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "omb-sync-fetch-together-")));
  dataDir = join(home, "cloud");
  made = join(dataDir, "task-workspaces", "owl", "thread1");
  closing = [];
  disk.opened = () => undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closing.reverse()) await close();
  rmSync(home, { recursive: true, force: true });
});

/** A file the bot made on My Cloud. */
function make(path: string, content: string) {
  const file = join(made, ...path.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function service() {
  const sync = createCloudSync({ dataDir, root: join(home, "Synced"), statfs: () => ({ totalBytes: 10 * GB, freeBytes: 9 * GB }) });
  closing.push(() => sync.close());
  return sync;
}
const ask = (sync: CloudSync, files: unknown, gone?: () => boolean) => sync.downloadTogether(BOT, { files }, gone);
const texts = (found: Array<Buffer | null>) => found.map((bytes) => bytes?.toString() ?? null);

it("gives for each file what its own download would serve, and nothing its own download would refuse", async () => {
  const sync = service();
  make("first.md", "first");
  make("empty.md", "");
  make("deep/er/last.md", "last");
  make(".git/config", "a path the desktop never asks for");
  make("large.bin", "x".repeat(TOGETHER_FILE_BYTES + 1));
  make("edited.md", "as it is now");
  writeFileSync(join(home, "secret.txt"), "outside");
  linkSync(join(home, "secret.txt"), join(made, "hard-link.md"));
  if (process.platform !== "win32") {
    symlinkSync(join(home, "secret.txt"), join(made, "link.md"));
    symlinkSync(home, join(made, "linked"));
  }
  const served = ["first.md", "empty.md", "deep/er/last.md", ".git/config"];
  const refused = ["gone.md", "../../../secret.txt", "deep", "hard-link.md", "", 7, null, ...(process.platform === "win32" ? [] : ["link.md", "linked/secret.txt"])];
  const alone = async (path: unknown) => sync.download(BOT, path).then(({ file }) => readFileSync(file, "utf8"), () => null);
  const expected = await Promise.all([...served, ...refused].map(alone));
  expect(expected).toEqual(["first", "", "last", "a path the desktop never asks for", ...refused.map(() => null)]);
  const files = [...served, ...refused].map((path, index) => ({ path, sha256: sha(expected[index] ?? "outside") }));
  expect(texts(await ask(sync, files))).toEqual(expected);
  expect(texts(await ask(sync, [
    { path: "large.bin", sha256: sha("x".repeat(TOGETHER_FILE_BYTES + 1)) }, { path: "edited.md", sha256: sha("as it was listed") }, { path: "edited.md" }, null, "first.md", files[0],
  ]))).toEqual([null, null, null, null, null, "first"]);
});

it("holds no more than its bounds, whatever is asked for", async () => {
  const sync = service();
  const quarter = "q".repeat(TOGETHER_BYTES / 4);
  make("quarter.md", quarter);
  make("small.md", "s");
  const wanted = { path: "quarter.md", sha256: sha(quarter) };
  const found = await ask(sync, [...Array.from({ length: 6 }, () => wanted), { path: "small.md", sha256: sha("s") }]);
  expect(found.map((bytes) => bytes !== null)).toEqual([true, true, true, true, false, false, false]);
  await expect(ask(sync, Array.from({ length: TOGETHER_FILES + 1 }, () => wanted))).rejects.toMatchObject({ status: 400 });
  await expect(ask(sync, "quarter.md")).rejects.toMatchObject({ status: 400 });
  await expect(sync.downloadTogether(BOT, null)).rejects.toMatchObject({ status: 400 });
  await expect(sync.downloadTogether("bot-owl-thread2", { files: [] })).rejects.toMatchObject({ status: 404 });
  let looks = 0;
  expect(await ask(sync, Array.from({ length: 5 }, () => wanted), () => ++looks > 2)).toHaveLength(2);
});

it("reads no file that is too large to give", async () => {
  const sync = service();
  const quarter = "q".repeat(TOGETHER_BYTES / 4), over = "x".repeat(TOGETHER_FILE_BYTES + 1);
  make("large.bin", over);
  make("small.md", "s");
  for (let n = 0; n < 5; n++) make(`quarter${n}.md`, quarter);
  const read: string[] = [];
  disk.opened = (file) => read.push(basename(file));
  await ask(sync, [{ path: "large.bin", sha256: sha(over) }, ...Array.from({ length: 5 }, (_, n) => ({ path: `quarter${n}.md`, sha256: sha(quarter) })), { path: "small.md", sha256: sha("s") }]);
  expect(read).toEqual(["quarter0.md", "quarter1.md", "quarter2.md", "quarter3.md"]);
});

it.each(["rewritten", "cut short while read"])("reads no more than its bounds of files that are no longer what was asked for: %s", async (how) => {
  const sync = service();
  for (let n = 0; n < 6; n++) make(`${n}.md`, "q".repeat(TOGETHER_BYTES / 4));
  const read: string[] = [];
  disk.opened = (file) => {
    read.push(basename(file));
    if (how === "cut short while read") writeFileSync(file, "q".repeat(TOGETHER_BYTES / 4 - 1));
  };
  expect(texts(await ask(sync, Array.from({ length: 6 }, (_, n) => ({ path: `${n}.md`, sha256: sha("as listed") }))))).toEqual(Array(6).fill(null));
  expect(read).toEqual(["0.md", "1.md", "2.md", "3.md"]);
});

it("gives nothing more of a folder that stops being shared, or goes away, meanwhile", async () => {
  for (const end of ["not shared", "removed"]) {
    const sync = service();
    const shared = sync.register({ computerId: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", computerName: "Studio", name: "Papers", pcPath: `/Users/me/${end}` });
    for (const name of ["a.md", "b.md"]) writeFileSync(join(shared.cloudPath, name), name);
    disk.opened = () => { if (end === "removed") rmSync(shared.cloudPath, { recursive: true, force: true }); else sync.unregister(shared.id, true); };
    const [first, second] = await sync.downloadTogether(shared.id, { files: ["a.md", "b.md"].map((path) => ({ path, sha256: sha(path) })) });
    if (end === "not shared") expect(first?.toString()).toBe("a.md");
    expect(second).toBeNull();
  }
});

it("a file rewritten or cut short while it is read is left out, one that grows is read no further, and the others stay whole", async () => {
  const sync = service();
  for (const path of ["a.md", "b.md", "c.md", "d.md"]) make(path, `as listed ${path}`);
  const files = (await sync.files(BOT)).map(({ path, sha256 }) => ({ path, sha256 }));
  disk.opened = (file) => {
    if (basename(file) === "b.md") make("b.md", "rewritten b.md");
    if (basename(file) === "c.md") make("c.md", "cut");
    if (basename(file) === "d.md") make("d.md", `as listed d.md${" and grown".repeat(TOGETHER_BYTES)}`);
  };
  expect(texts(await ask(sync, files))).toEqual(["as listed a.md", null, null, "as listed d.md"]);
});

type Send = (url: string, init: RequestInit) => Promise<Response>;
type Offers = { fetchTogether?: undefined; together?: undefined };
/** The desktop's own Files service over HTTP to the real routes. */
async function cloud({ offers = {}, platform = process.platform, freeBytes = () => 100 * GB }: { offers?: Offers; platform?: NodeJS.Platform; freeBytes?: () => number } = {}) {
  const routes = createCloudSyncRoutes({ dataDir, root: join(home, "Synced"), cloudHome: () => true, statfs: () => ({ totalBytes: 10 * GB, freeBytes: 9 * GB }) });
  let auth = owner;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname === "/api/bots") { json(res, 200, { bots: [{ id: "owl", name: "Owl", tasks: [{ threadId: "thread1", title: "Report" }] }] }); return; }
    const answer: typeof json = (target, status, body) => json(target, status, url.pathname === "/api/sync" ? { ...body as object, ...offers } : body);
    try { await dispatchRoutes([routes], { req, res, url, path: url.pathname, method: req.method!, auth, json: answer, readBody }); } catch { res.destroy(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); routes.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pc = join(home, "pc"), here = join(pc, "Documents", "MausBot", "Owl", "Report");
  const calls: string[] = [], asked: string[] = [], marked: string[] = [], trashed: string[] = [];
  let send: Send = fetch, markDownloaded = async (_file: string) => {};
  mkdirSync(join(pc, "user"), { recursive: true });
  writeFileSync(join(pc, "user", "settings.json"), JSON.stringify({ version: 2, shared: [], outputs: { enabled: true, since: 0 } }));
  const open = () => createCloudFilesService({
    settingsFile: join(pc, "user", "settings.json"), stateFile: join(pc, "user", "state.db"), documentsDir: join(pc, "Documents"), localDataDir: join(pc, ".openmausbot"), homeDir: pc,
    hostname: "PC", cloudOrigin: () => origin, platform, freeBytes, watch: () => () => {},
    trashItem: async (file: string) => { trashed.push(readFileSync(file, "utf8")); rmSync(file); },
    markDownloaded: async (file: string) => { marked.push(file); await markDownloaded(file); },
    fetch: (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      calls.push(`${init.method} ${pathname.split("/").at(-1)}`);
      if (pathname.endsWith("/file")) asked.push(searchParams.get("path")!);
      if (isTogether(url)) asked.push(...JSON.parse(init.body as string).files.map((file: { path: string }) => file.path));
      return send(url, init);
    },
  });
  let service = open();
  closing.push(() => service.close());
  return {
    routes, origin, calls, asked, marked, trashed, here,
    as: (next: RequestAuth) => { auth = next; },
    intercept(next: Send) { send = next; },
    onMark(next: (file: string) => Promise<void>) { markDownloaded = next; },
    restart() { service.close(); service = open(); },
    read: (path: string) => readFileSync(join(here, ...path.split("/")), "utf8"),
    names: () => (existsSync(here) ? readdirSync(here).sort() : []),
    async pass() {
      for (const list of [calls, asked, marked, trashed]) list.length = 0;
      await service.pass();
      const { phase, outputs } = service.state();
      return { phase, problem: outputs.problem };
    },
  };
}
const counted = (calls: string[]) => Object.fromEntries([...new Set(calls)].sort().map((call) => [call, calls.filter((other) => other === call).length]));
const isTogether = (url: string) => url.endsWith("/fetch-together");
/** As large as a file in a shared request may be: PER_REQUEST of these fill one, as 64 small files do. */
const large = (text: string) => text.padEnd(TOGETHER_FILE_BYTES, ".");
const PER_REQUEST = TOGETHER_BYTES / TOGETHER_FILE_BYTES;
/** The real answer up to `at` bytes, then the connection fails. */
async function cutAnswer(url: string, init: RequestInit, at: number, failed = () => {}) {
  const whole = Buffer.from(await (await fetch(url, init)).arrayBuffer());
  let sent = false;
  return new Response(new ReadableStream({ pull(body) {
    if (sent) { failed(); body.error(new TypeError("terminated")); return; }
    sent = true;
    body.enqueue(new Uint8Array(whole.subarray(0, at)));
  } }, { highWaterMark: 0 }));
}
const fine = { phase: "idle", problem: null };

it("brings 130 small files down in 3 requests and a large one on its own, each marked while still hidden, and a second pass fetches nothing", async () => {
  const c = await cloud();
  for (let n = 0; n < 130; n++) make(`site/${n % 7}/${n}.html`, n ? `page ${n}` : "");
  make("video.bin", "v".repeat(TOGETHER_FILE_BYTES + 1));
  c.onMark(async (file) => { expect(basename(file)).toMatch(/^\..*\.omb-sync-[0-9a-f]{8}$/); });
  expect(await c.pass()).toEqual(fine);
  expect(counted(c.calls)).toEqual({ "GET bots": 1, "GET file": 1, "GET files": 1, "GET sync": 1, "POST fetch-together": 3 });
  expect(c.marked).toHaveLength(131);
  for (let n = 0; n < 130; n++) expect(c.read(`site/${n % 7}/${n}.html`)).toBe(n ? `page ${n}` : "");
  expect(c.names()).toEqual(["site", "video.bin"]);
  expect(await c.pass()).toEqual(fine);
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1 });
}, hostTimeout(60_000));

it("fetches one new file with today's call", async () => {
  const c = await cloud();
  make("report.md", "# Q3");
  expect(await c.pass()).toEqual(fine);
  expect(counted(c.calls)).toMatchObject({ "GET file": 1 });
  expect(c.calls).not.toContain("POST fetch-together");
  expect(c.read("report.md")).toBe("# Q3");
});

it.each([
  { cloud: "an older one", offers: { fetchTogether: undefined, together: undefined } },
  { cloud: "one that only takes files together", offers: { fetchTogether: undefined } },
])("uses today's calls with a Cloud that does not offer it: $cloud", async ({ offers }) => {
  const c = await cloud({ offers });
  for (let n = 0; n < 5; n++) make(`${n}.md`, `file ${n}`);
  expect(await c.pass()).toEqual(fine);
  expect(c.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  expect(c.calls.filter((call) => call === "GET file")).toHaveLength(5);
  expect(c.names()).toHaveLength(5);
});

it("falls back to today's calls when the request is refused, not understood, cut off or timed out, trying it again only in the next pass", async () => {
  const c = await cloud();
  const flipped = (at: number): Send => async (url, init) => {
    const whole = Buffer.from(await (await fetch(url, init)).arrayBuffer());
    whole[whole.length - at]! ^= 1;
    return new Response(whole);
  };
  const answers: Array<{ answer: Send; files: number; alone: number; text?: typeof large }> = [
    { answer: async () => new Response("no such route", { status: 404 }), files: 3 * PER_REQUEST, alone: 3 * PER_REQUEST, text: large },
    { answer: async () => new Response("blocked by a proxy", { status: 403 }), files: 9, alone: 9 },
    { answer: async () => new Response("<html>hello</html>"), files: 9, alone: 9 },
    { answer: async () => new Response("[true]\n"), files: 9, alone: 9 },
    { answer: async () => new Response(null), files: 9, alone: 9 },
    { answer: async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }, files: 9, alone: 9 },
    { answer: flipped(1), files: 9, alone: 1 },
    { answer: (url, init) => cutAnswer(url, init, "[true,true,true,true,true,true,true,true,true]\n".length + 2 * "round 7 file 0".length + 3), files: 9, alone: 7 },
  ];
  for (const [round, { answer, files, alone, text = String }] of answers.entries()) {
    c.intercept((url, init) => (isTogether(url) ? answer(url, init) : fetch(url, init)));
    for (let n = 0; n < files; n++) make(`${round}/${n}.md`, text(`round ${round} file ${n}`));
    expect(await c.pass()).toEqual(fine);
    expect(c.calls.filter((call) => call === "POST fetch-together").length).toBeLessThanOrEqual(2);
    expect(c.calls.filter((call) => call === "GET file")).toHaveLength(alone);
    for (let n = 0; n < files; n++) expect(c.read(`${round}/${n}.md`)).toBe(text(`round ${round} file ${n}`));
    expect(readdirSync(join(c.here, String(round)))).toHaveLength(files);
  }
  c.intercept(fetch);
  for (let n = 0; n < 5; n++) make(`later/${n}.md`, `later file ${n}`);
  expect(await c.pass()).toEqual(fine);
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1, "POST fetch-together": 1 });
});

it.each([10, TOGETHER_FILES + 10])("fetches the %i files a refused request leaves two at a time, never more", async (files) => {
  const c = await cloud();
  for (let n = 0; n < files; n++) make(`${n}.md`, `file ${n}`);
  let now = 0, most = 0;
  c.intercept(async (url, init) => {
    if (isTogether(url)) return new Response("no such route", { status: 404 });
    if (!url.includes("/file?")) return fetch(url, init);
    most = Math.max(most, ++now);
    try {
      const whole = await fetch(url, init);
      return new Response(await whole.arrayBuffer(), { status: whole.status, headers: whole.headers });
    } finally { now--; }
  });
  expect(await c.pass()).toEqual(fine);
  expect(c.names()).toHaveLength(files);
  expect(most).toBe(2);
});

it("brings a large file down while a shared request is still under way", async () => {
  const c = await cloud();
  for (const path of ["a.md", "b.md"]) make(path, path);
  make("large.bin", "x".repeat(TOGETHER_FILE_BYTES + 1));
  let largeAsked = () => {};
  const asked = new Promise<void>((resolve) => { largeAsked = resolve; });
  c.intercept(async (url, init) => {
    if (isTogether(url)) await asked;
    if (url.includes("/file?")) largeAsked();
    return fetch(url, init);
  });
  expect(await c.pass()).toEqual(fine);
  expect(c.names()).toEqual(["a.md", "b.md", "large.bin"]);
});

it("leaves no half-written file behind when this computer can't write one", async () => {
  const c = await cloud();
  for (const path of ["a.md", "b.md"]) make(path, `file ${path}`);
  const write = fs.promises.writeFile;
  vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file, content, options) => {
    if (!String(file).includes("b.md")) return write(file, content, options);
    await write(file, "half", options);
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  await c.pass();
  expect(c.names()).toEqual(["a.md"]);
  vi.restoreAllMocks();
  expect(await c.pass()).toEqual(fine);
  expect(c.read("b.md")).toBe("file b.md");
});

it.each(["the app stays open", "the app is restarted"])("a connection lost mid-answer keeps what had arrived whole, and the next pass asks only for the rest: %s", async (then) => {
  const c = await cloud();
  for (let n = 0; n < 70; n++) make(`${n}.md`, `file ${n} ${"x".repeat(1_000)}`);
  let requests = 0, offline = false;
  c.intercept(async (url, init) => {
    if (offline) throw new TypeError("fetch failed");
    return isTogether(url) && ++requests === 2 ? cutAnswer(url, init, 3_000, () => { offline = true; }) : fetch(url, init);
  });
  expect((await c.pass()).phase).toBe("offline");
  const landed = c.names();
  // Of the second request's 6 files, 2 had arrived whole.
  expect(landed.length).toBeGreaterThanOrEqual(2);
  expect(landed.length).toBeLessThan(70);
  expect(landed.filter((name) => !/^\d+\.md$/.test(name))).toEqual([]);
  for (const name of landed) expect(c.read(name)).toBe(readFileSync(join(made, name), "utf8"));
  c.intercept(fetch);
  if (then === "the app is restarted") c.restart();
  expect(await c.pass()).toEqual(fine);
  expect(c.asked).toHaveLength(70 - landed.length);
  expect(c.asked.filter((path) => landed.includes(path))).toEqual([]);
  expect(c.names()).toHaveLength(70);
});

it("a file changed or removed on My Cloud since the listing is settled on its own; one that keeps failing is the only problem", async () => {
  const c = await cloud();
  for (const path of ["a.md", "b.md", "c.md", "d.md"]) make(path, `v1 ${path}`);
  c.intercept(async (url, init) => {
    if (isTogether(url)) { make("b.md", "a newer b.md"); rmSync(join(made, "c.md")); }
    return fetch(url, init);
  });
  expect(await c.pass()).toEqual(fine);
  expect(c.names()).toEqual(["a.md", "b.md", "d.md"]);
  expect(c.read("b.md")).toBe("a newer b.md");
  expect(counted(c.calls)).toMatchObject({ "GET file": 2, "POST fetch-together": 1 });

  make("good.md", "good");
  make("bad.md", "bad");
  c.intercept(fetch);
  c.onMark(async (file) => { if (file.includes("bad.md")) throw new Error("File is locked"); });
  for (const problem of [null, null, "bad.md: File is locked"]) expect(await c.pass()).toEqual({ phase: "idle", problem });
  expect(c.names().filter((name) => !name.startsWith("."))).toEqual(["a.md", "b.md", "d.md", "good.md"]);
  expect(c.read("good.md")).toBe("good");
});

it("never touches what the person changed here, before the pass or while files arrive", async () => {
  const c = await cloud();
  const old = 1_792_000_000;
  for (const path of ["before.md", "during.md", "untouched.md"]) make(path, `v1 ${path}`);
  expect(await c.pass()).toEqual(fine);
  for (const path of ["before.md", "during.md", "untouched.md", "taken.md"]) make(path, `v2 ${path}`);
  const edit = (path: string, text: string) => { writeFileSync(join(c.here, path), text); utimesSync(join(c.here, path), old, old); };
  edit("before.md", "my edit");
  c.onMark(async (file) => {
    if (file.includes("during.md")) edit("during.md", "my edit just now");
    if (file.includes("taken.md")) edit("taken.md", "my own file");
  });
  expect(await c.pass()).toEqual(fine);
  expect(counted(c.calls)).toEqual({ "GET files": 1, "GET sync": 1, "POST fetch-together": 1 });
  expect(["before.md", "during.md", "taken.md", "untouched.md"].map(c.read)).toEqual(["my edit", "my edit just now", "my own file", "v2 untouched.md"]);
  expect(c.trashed).toEqual(["v1 untouched.md"]);
  const beside = c.names().filter((name) => name.includes("(new from My Cloud"));
  expect(beside.map((name) => c.read(name))).toEqual(["v2 before.md"]);
});

it("asks for no file this computer has no room for", async () => {
  let free = GB + 21;
  const c = await cloud({ freeBytes: () => free - 10 * c.names().length });
  for (let n = 0; n < 5; n++) make(`${n}.md`, n < 2 ? "ten bytes." : "more than what is left");
  expect(await c.pass()).toEqual(fine);
  expect(c.asked).toEqual(["0.md", "1.md"]);
  await c.pass();
  expect(c.asked).toEqual([]);
  free = 100 * GB;
  await c.pass();
  expect(c.asked).toEqual(["2.md", "3.md", "4.md"]);
  expect(c.names()).toHaveLength(5);
});

it("asks for no more files together once this computer's disk has filled up meanwhile", async () => {
  let free = 100 * GB;
  const c = await cloud({ freeBytes: () => free });
  for (let n = 0; n < 3 * PER_REQUEST; n++) make(`${n}.md`, large(`file ${n}`));
  c.intercept((url, init) => { if (isTogether(url)) free = GB; return fetch(url, init); });
  await c.pass();
  expect(c.asked.length, "only the two requests already under way").toBeLessThanOrEqual(2 * PER_REQUEST);
  expect(c.names()).toEqual([]);
  free = 100 * GB;
  c.intercept(fetch);
  expect(await c.pass()).toEqual(fine);
  expect(c.names()).toHaveLength(3 * PER_REQUEST);
});

it.skipIf(process.platform === "win32")("never asks for an agent's config, or on Windows for a name Windows can't hold", async () => {
  const c = await cloud({ platform: "win32" });
  for (const path of ["a.md", "b.md", ".mcp.json", ".Claude/settings.json", "sub/CLAUDE.md", ".git/config", "aux.txt", "what?.md", "dot./x.md"]) make(path, path);
  expect(await c.pass()).toEqual(fine);
  expect(c.asked.sort()).toEqual(["a.md", "b.md"]);
  expect(c.names()).toEqual(["a.md", "b.md"]);
});

it("answers a session as the file's own download does: the owner's only, and a folder it may not see is not there", async () => {
  const c = await cloud();
  make("a.md", "a");
  const post = () => fetch(`${c.origin}/api/sync/folders/${BOT}/fetch-together`, { method: "POST", body: JSON.stringify({ files: [{ path: "a.md", sha256: sha("a") }] }) });
  const statuses = async () => [(await post()).status, (await fetch(`${c.origin}/api/sync/folders/${BOT}/file?path=a.md`)).status];
  for (const auth of [{ ...owner, scopes: ["client"] }, { ...owner, kind: "loopback" }, { ...owner, scopes: [] }]) {
    c.as(auth as unknown as RequestAuth);
    expect(await statuses()).toEqual([403, 403]);
  }
  c.as(owner);
  c.routes.showFolders(() => () => false);
  expect(await statuses()).toEqual([404, 404]);
  c.routes.showFolders(() => () => true);
  expect(await statuses()).toEqual([200, 200]);
  const answer = await post();
  expect(await answer.text()).toBe("[true]\na");
  expect(Object.fromEntries(answer.headers)).toMatchObject({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "content-disposition": "attachment", "content-security-policy": "sandbox", "cache-control": "no-store" });
});
