// /api/bot-moves/:bot/code over real requests between two places, carried by the app's own module (electron/move-code.mjs):
// who may ask, a place that is not taking the bot, a pack in parts, and what is left behind.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { codeSaid, createCodeCarrier, lookAtCode, codeThere } from "../../electron/move-code.mjs";
import { commit, digest, put, repository, run, state, temporary } from "../move-code/testing.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createBotMoveCodeRoutes, type BotMoveCodeDeps } from "./bot-move-code.ts";
import { PASS } from "./table.ts";

const BOT = "rover", ROUTE = `/api/bot-moves/${BOT}/code`;
const temp: ReturnType<typeof temporary>[] = [], servers: Server[] = [];
let root = "", src = "";
beforeEach(() => { const made = temporary(); temp.push(made); root = made.root; src = repository(join(root, "projects", "app")); });
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => { server.closeAllConnections(); server.close(done); });
  for (const made of temp.splice(0)) made.remove();
});

type Task = { threadId: string; cwd?: string; resumeCursors?: object };
interface Place { bot: Partial<BotRecord> & { id: string; name: string }; dataDir: string; call: any; fetch: any; upload: any; role: { owner: boolean; auth: Partial<RequestAuth> } }
async function place(name: string, selfKind: BotMoveCodeDeps["selfKind"], bot: Partial<BotRecord>, more: Partial<BotMoveCodeDeps> = {}): Promise<Place> {
  const dataDir = join(root, name), role: Place["role"] = { owner: true, auth: { kind: "loopback", desktopMain: true } as Partial<RequestAuth> };
  mkdirSync(dataDir, { recursive: true });
  const mine = { id: BOT, name: "Rover", threadId: "t1", tasks: [], ...bot } as unknown as Place["bot"];
  const store = { bot: (id: string) => (id === BOT ? mine : null), bots: [mine], groups: [], patchBot: (_: string, patch: object) => Object.assign(mine, patch),
    patchTask: (_: string, threadId: string, patch: object) => Object.assign((mine.tasks as unknown as Task[]).find((task) => task.threadId === threadId)!, patch) } as unknown as BotMoveCodeDeps["store"];
  const handler = createBotMoveCodeRoutes({ enabled: true, owner: () => role.owner, dataDir, selfKind, store, ...more });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void Promise.resolve(handler({ req, res, url, path: url.pathname, method: req.method!, auth: role.auth as RequestAuth,
      json: (_res: unknown, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
      readBody: async () => { const parts: Buffer[] = []; for await (const part of req) parts.push(part as Buffer); return JSON.parse(Buffer.concat(parts).toString() || "null"); } } as never))
      .then((out) => { if (out === PASS) { res.writeHead(404); res.end(); } }, (error) => { res.writeHead(500); res.end(JSON.stringify({ error: String(error) })); });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const answer = async (said: Response) => ({ ok: said.ok, status: said.status, body: await said.json().catch(() => null) });
  return { bot: mine, dataDir, role, fetch: (route: string) => fetch(`${base}${route}`),
    call: async (method: string, route: string, body?: unknown) => answer(await fetch(`${base}${route}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })),
    upload: async (route: string, bytes: Uint8Array) => answer(await fetch(`${base}${route}`, { method: "POST", body: Buffer.from(bytes) })) };
}
const carrier = (from: Place, to: Place, id = "move-1") => createCodeCarrier({ botId: BOT, id, source: async () => from, target: async () => to, sleep: async () => {}, refuse: (look) => new Error(look.why), kept: { read: () => undefined, write: () => {} } });
const coming = { hidden: true, movedTo: { state: "moving", back: true, team: { id: "computer-1", name: "Laptop" } } } as unknown as Partial<BotRecord>;
const under = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);

it("a bot's project goes from one place to the other, its chats go on in the new checkout, and nothing is left between", async () => {
  put(src, "new.txt", "new\n");
  const was = state(src);
  const from = await place("laptop", "computer", { cwd: src });
  const to = await place("garage", "server", { ...coming, cwd: src, tasks: [{ threadId: "t1", cwd: src, resumeCursors: { claude: "old" } }, { threadId: "t2", cwd: "/elsewhere" }] } as never);
  const look = async () => lookAtCode({ botId: BOT, source: from, there: await codeThere(BOT, to) });
  expect(await look()).toEqual({ goes: true });
  put(src, "config/.env copy", "KEY=1\n"); commit(src, "by mistake");
  rmSync(join(src, "config"), { recursive: true }); commit(src, "taken out");
  put(src, "app.env.ts", "export {};\n"); commit(src, "code about an environment");
  expect(await look(), "said when an older commit that goes holds one").toEqual({ goes: true, history: "config/.env copy" });
  run(src, "reset", "-q", "--soft", was.head); run(src, "reset", "-q"); rmSync(join(src, "app.env.ts"));
  const before = digest(src), code = carrier(from, to);
  await code.prepare();
  await expect(code.ready()).rejects.toMatchObject({ restart: true });
  await code.carry();
  await code.ready();
  expect(to.bot.cwd, "until it is placed, ready or not, the bot there works where it did").toBe(src);
  const placed = await code.place(), there = join(to.dataDir, "workspaces", BOT, "moved-projects", "app");
  expect(placed).toEqual({ how: "own", folder: there });
  expect(await code.place(), "asked again, the same answer").toEqual(placed);
  expect(state(there)).toEqual(was);
  expect(to.bot.cwd).toBe(there);
  expect(to.bot.tasks).toEqual([{ threadId: "t1", cwd: there, resumeCursors: {} }, { threadId: "t2", cwd: "/elsewhere" }]);
  await code.drop();
  expect(under(join(from.dataDir, "tmp", "move-code"))).toEqual([]);
  expect(under(join(to.dataDir, "workspaces", BOT, "moved-projects"))).toEqual(["app"]);
  expect(digest(src)).toBe(before);
});

it("is the owner's alone, for a bot that is here, and is placed only for one that is coming", async () => {
  const from = await place("laptop", "computer", { cwd: src }), to = await place("garage", "server", { cwd: "/its/own" });
  const code = carrier(from, to);
  await code.carry();
  await expect(code.place(), "a bot that lives there is never pointed elsewhere").rejects.toThrow("not coming here");
  expect(to.bot.cwd).toBe("/its/own");
  expect(under(join(to.dataDir, "workspaces", BOT, "moved-projects")).filter((name) => name !== ".arriving")).toEqual([]);
  to.role.owner = false;
  for (const [method, what] of [["GET", "/there"], ["POST", "/look"], ["POST", "/pack"], ["GET", "/part?id=a&offset=0&length=1"], ["POST", "/part?id=a&offset=0"], ["POST", "/stage"], ["POST", "/place"], ["DELETE", "?id=a"]] as const) {
    expect((await to.call(method, `${ROUTE}${what}`, method === "POST" ? {} : undefined)).status, what).toBe(403);
  }
  to.role.owner = true;
  // A phone with full access is an owner's session, which a server's owner signs in with too.
  const phone = { kind: "session", scopes: ["admin", "client"] } as unknown as Partial<RequestAuth>;
  from.role.auth = to.role.auth = phone;
  expect((await to.call("GET", `${ROUTE}/there`)).status).toBe(200);
  for (const [method, what] of [["GET", "/there"], ["POST", "/pack"], ["GET", "/part?id=move-1&offset=0&length=1"], ["DELETE", "?id=a"]] as const) {
    expect((await from.call(method, `${ROUTE}${what}`, method === "POST" ? {} : undefined)).status, `this computer, ${what}`).toBe(403);
  }
  expect((await to.call("POST", "/api/bot-moves/other/code/look", { v: 1, ask: "a", there: {} })).status).toBe(404);
  expect((await to.call("POST", `${ROUTE}/stage`, { v: 1, ask: "a", id: "../../x", manifest: {}, pack: {} })).status).toBe(400);
  expect((await to.call("DELETE", `${ROUTE}?id=..%2F..`)).status).toBe(400);
  expect((await to.call("GET", `${ROUTE}/part?id=..&offset=0&length=5`)).status).toBe(404);
});

it("says why code stays, and a pack that arrived damaged is asked for again", async () => {
  const from = await place("laptop", "computer", { cwd: src }), to = await place("garage", "server", { ...coming });
  const there = await codeThere(BOT, to);
  const made = (await from.call("POST", `${ROUTE}/pack`, { v: 1, ask: "p", id: "move-1", there })).body;
  const bytes = new Uint8Array(await (await from.fetch(`${ROUTE}/part?id=move-1&offset=0&length=${made.pack.size}`)).arrayBuffer());
  const damaged = bytes.slice(); damaged[bytes.length - 1]! ^= 1;
  const send = (offset: number, part: Uint8Array) => to.upload(`${ROUTE}/part?id=move-1&sha256=${made.pack.sha256}&offset=${offset}`, part);
  const stage = async (ask: string) => (await to.call("POST", `${ROUTE}/stage`, { v: 1, ask, id: "move-1", manifest: made.manifest, pack: made.pack })).body;
  expect((await send(0, damaged)).body).toEqual({ received: bytes.length });
  expect(await stage("one")).toEqual({ v: 1, staged: false, received: 0 });
  expect((await send(5, bytes.slice(5))).body, "a part out of turn is told where to go on").toEqual({ received: 0 });
  await send(0, bytes.slice(0, 5)); await send(5, bytes.slice(5));
  expect(await stage("two")).toEqual({ v: 1, staged: true });
  writeFileSync(join(src, ".git", "MERGE_HEAD"), "x");
  expect((await from.call("POST", `${ROUTE}/pack`, { v: 1, ask: "again", id: "move-1", there })).body).toMatchObject({ goes: false, why: "busy" });
}, 60_000);

it("waits a while and then says it is working, and the same ask gets the one answer", async () => {
  const from = await place("laptop", "computer", { cwd: src }, { answerMs: 0 });
  const ask = { v: 1, ask: "slow", there: { git: "ok", ignoresCase: false, pathRoom: 3900, freeBytes: null, tip: null, branch: null, roots: [] } };
  expect((await from.call("POST", `${ROUTE}/look`, ask)).status).toBe(202);
  await expect.poll(async () => (await from.call("POST", `${ROUTE}/look`, ask)).status, { timeout: 30_000, interval: 50 }).toBe(200);
  expect((await from.call("POST", `${ROUTE}/look`, ask)).body).toMatchObject({ goes: true, name: "app", branch: "main" });
});

it("a step that waits reads the older commits for a short time, a move and its pack for a longer one", async () => {
  put(src, ".env", "KEY=1"); commit(src, "in"); rmSync(join(src, ".env")); commit(src, "out");
  const there = await codeThere(BOT, await place("garage", "server", { ...coming }));
  const said = async (name: string, historyMs: BotMoveCodeDeps["historyMs"]) => {
    const from = await place(name, "computer", { cwd: src }, { historyMs });
    const ask = async (what: string, more: object) => { const { history, unchecked } = (await from.call("POST", `${ROUTE}/${what}`, { v: 1, ask: `${what}-${Object.keys(more).length}`, there, ...more })).body; return history ?? (unchecked ? "unchecked" : "none"); };
    return [await ask("look", {}), await ask("look", { moving: true }), await ask("pack", { id: "move-1" })];
  };
  expect(await said("short", { step: 0 })).toEqual(["unchecked", ".env", ".env"]);
  expect(await said("long", { moving: 0 })).toEqual([".env", "unchecked", "unchecked"]);
});

it("a move that ended without a word leaves its files a day at most", async () => {
  const from = await place("laptop", "computer", { cwd: src }), to = await place("garage", "server", { ...coming });
  const code = carrier(from, to, "lost");
  await code.carry();
  const left = [join(from.dataDir, "tmp", "move-code", `${BOT}-lost`), join(to.dataDir, "workspaces", BOT, "moved-projects", ".arriving", "lost")];
  await carrier(from, to, "other").prepare();
  expect(left.map((folder) => existsSync(folder))).toEqual([true, true]);
  for (const folder of left) utimesSync(folder, new Date(Date.now() - 25 * 3_600_000), new Date(Date.now() - 25 * 3_600_000));
  await carrier(from, to, "other").prepare();
  expect(left.map((folder) => existsSync(folder))).toEqual([false, false]);
  expect(readFileSync(join(src, "a.txt"), "utf8")).toBe("one\n");
});

it("what a pack holds is held against the yes by the pack itself, whatever happened since the look, from a server that says so and from one before that", async () => {
  const names = { folder: "app", from: null, place: "Garage" }, agreed = codeSaid({ goes: true }, names, src), to = await place("garage", "server", { ...coming });
  const from = await place("laptop", "computer", { cwd: src });
  for (const [n, old] of [false, true].entries()) for (const [change, now] of [[() => { put(src, `${n}.env`, "KEY=1"); commit(src, "in"); rmSync(join(src, `${n}.env`)); commit(src, "out"); }, /^Older commits in app contain /u],
    [() => { from.bot.cwd = repository(join(root, `other-${n}`, "app")); }, /^The code in app goes along/u]] as const) {
    const was = state(src).head;
    let packed = false, sent = 0;
    const source = { ...from, call: async (method: string, route: string, body?: unknown) => {
      if (route.startsWith("/api/bots")) return { ok: true, status: 200, body: { bots: [from.bot] } };
      if (route.endsWith("/pack") && !packed) { packed = true; change(); }
      const said = await from.call(method, route, body);
      if (old && route.endsWith("/pack") && said.body?.goes) { delete said.body.folder; delete said.body.history; }
      return said;
    } };
    const target = { ...to, call: (method: string, route: string, body?: unknown) => { if (route.endsWith("/stage")) sent++; return to.call(method, route, body); }, upload: (route: string, bytes: Uint8Array) => { sent++; return to.upload(route, bytes); } };
    const kept: Record<string, unknown> = { agreed };
    const code = createCodeCarrier({ botId: BOT, id: `move-${n}`, source: async () => source, target: async () => target, sleep: async () => {}, called: (folder) => basename(folder),
      refuse: (look) => new Error(look.now ? look.now.join(" ") : look.why), kept: { read: () => kept, write: (more) => Object.assign(kept, more) } });
    await code.prepare();
    await expect(code.carry()).rejects.toThrow(now);
    expect([packed, sent]).toEqual([true, 0]);
    await code.drop();
    from.bot.cwd = src;
    run(src, "reset", "-q", "--hard", was);
  }
}, 120_000);
