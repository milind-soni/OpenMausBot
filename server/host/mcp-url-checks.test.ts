import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { RemoteMcpSpec } from "../contracts.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { createMcpUrlChecks, initializeAnswer, RECHECK_AFTER_ENGINE_MS, RECHECK_NOT_MCP_MS, RETRY_LISTED_MS, SAME_OUTAGE_MS, UNREACHABLE, unreachableNotice, type UrlAnswer } from "./mcp-url-checks.ts";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const WIKI = { wiki: { type: "http" as const, url: "https://wiki.example.test/", headers: {} } };
const PAUL = { id: "paul", name: "Paul" }, IRIS = { id: "iris", name: "Iris" };

/** Checks over WIKI whose probe answers `answer()`, with a settable clock; `probes` counts the probes. */
function checksOf(answer: () => UrlAnswer | Promise<UrlAnswer>, options: { file?: string; servers?: () => Record<string, { url: string }> } = {}) {
  let clock = 1_000, probes = 0;
  const told: string[] = [];
  const checks = createMcpUrlChecks({
    servers: options.servers ?? (() => WIKI), users: () => [PAUL], tell: (text) => told.push(text), now: () => clock,
    probe: async () => { probes += 1; return answer(); }, ...(options.file ? { file: options.file } : {}),
  });
  return { checks, told, probes: () => probes, tick: (ms: number) => { clock += ms; } };
}

it("tries a server left out again after half an hour, keeping it out meanwhile, and lets it back once it answers as MCP", async () => {
  let answer: UrlAnswer = { ok: false, status: 405 };
  const { checks, probes, tick } = checksOf(() => answer);
  checks.checkAll();
  await checks.settled();
  expect(Object.keys(checks.usable(PAUL, { ...WIKI }))).toEqual([]);
  tick(RECHECK_NOT_MCP_MS - 1);
  expect(Object.keys(checks.usable(PAUL, { ...WIKI }))).toEqual([]);
  await checks.settled();
  expect(probes(), "not due yet").toBe(1);
  answer = { ok: true };
  tick(1);
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "out until the new check says otherwise").toEqual([]);
  await checks.settled();
  expect(probes()).toBe(2);
  expect(Object.keys(checks.usable(PAUL, { ...WIKI }))).toEqual(["wiki"]);
});

it("keeps a server left out when a recheck merely times out: only a real MCP answer brings it back", async () => {
  let answer: UrlAnswer = { ok: false, status: 405 };
  const { checks, probes, tick } = checksOf(() => answer);
  checks.checkAll();
  await checks.settled();
  answer = { ok: false };
  tick(RECHECK_NOT_MCP_MS);
  checks.usable(PAUL, { ...WIKI });
  await checks.settled();
  expect(probes()).toBe(2);
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "a timeout proves nothing").toEqual([]);
  tick(RECHECK_NOT_MCP_MS - 1);
  checks.usable(PAUL, { ...WIKI });
  await checks.settled();
  expect(probes(), "the failed recheck counts as a try").toBe(2);
});

it("keeps a server in that answered 404 (it may hide until signed in), a redirect, or a probe that throws", async () => {
  for (const answer of [() => ({ ok: false, status: 404 }) as UrlAnswer, () => ({ ok: false, status: 307 }) as UrlAnswer, (): UrlAnswer => { throw new Error("boom"); }]) {
    const { checks } = checksOf(answer);
    checks.changed(["wiki"]);
    await checks.settled();
    expect(checks.off(PAUL, ["wiki"])).toEqual([]);
  }
});

it("checks a server an engine reports failed at most once per address in ten minutes; a change is checked at once", async () => {
  const { checks, probes, tick } = checksOf(() => ({ ok: true }));
  for (let session = 0; session < 5; session += 1) {
    checks.engineFailed(["wiki"]);
    await checks.settled();
  }
  expect(probes()).toBe(1);
  checks.changed(["wiki"]);
  await checks.settled();
  expect(probes()).toBe(2);
  tick(RECHECK_AFTER_ENGINE_MS);
  checks.engineFailed(["wiki"]);
  await checks.settled();
  expect(probes()).toBe(3);
});

it("tells the person once, across restarts, and again for a server whose address changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-url-checks-"));
  dirs.push(dir);
  const file = join(dir, "mcp-url-checks.json");
  let current: Record<string, { url: string }> = WIKI;
  for (let start = 0; start < 2; start += 1) {
    const { checks, told } = checksOf(() => ({ ok: false, status: 405 }), { file, servers: () => current });
    checks.checkAll();
    await checks.settled();
    expect(told, `start ${start}`).toHaveLength(start === 0 ? 1 : 0);
  }
  current = { wiki: { url: "https://wiki.example.test/other" } };
  const { checks, told } = checksOf(() => ({ ok: false, status: 405 }), { file, servers: () => current });
  checks.checkAll();
  await checks.settled();
  expect(told).toHaveLength(1);
});

it("reads a web page's answer to MCP's first request as its HTTP status, and a refused connection as no status", async () => {
  // A web page that serves GET only.
  const page = await serve((request, response) => {
    response.writeHead(request.method === "GET" ? 200 : 405, { "content-type": "text/html" });
    response.end("<html></html>");
  });
  expect(await initializeAnswer({ type: "http", url: `${page}/pages/1/`, headers: {} }, { timeoutMs: 10_000 })).toEqual({ ok: false, status: 405 });
  expect(await initializeAnswer({ type: "http", url: "http://127.0.0.1:9/mcp", headers: {} }, { timeoutMs: 10_000 })).toEqual({ ok: false });
});

it("counts a server of MCP's older HTTP+SSE transport, saved as http, as MCP: it refuses the POST but streams to a GET", async () => {
  const legacy = await serve((request, response) => {
    if (request.method !== "GET") return void response.writeHead(405).end();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: endpoint\ndata: /messages?session=1\n\n");
  });
  expect(await initializeAnswer({ type: "http", url: `${legacy}/sse`, headers: {} }, { timeoutMs: 10_000 })).toEqual({ ok: true });
});

it("reads a legacy SSE server whatever case its content type is in, and a POST 405 whose GET tells nothing as no answer", async () => {
  const upper = await serve((request, response) => {
    if (request.method !== "GET") return void response.writeHead(405).end();
    response.writeHead(200, { "content-type": "Text/Event-Stream" });
    response.write("event: endpoint\ndata: /messages?session=1\n\n");
  });
  expect(await initializeAnswer({ type: "http", url: `${upper}/sse`, headers: {} }, { timeoutMs: 10_000 })).toEqual({ ok: true });
  const refused = await serve((request, response) => { response.writeHead(request.method === "GET" ? 401 : 405).end(); });
  expect(await initializeAnswer({ type: "http", url: `${refused}/mcp`, headers: {} }, { timeoutMs: 10_000 }), "neither MCP nor a page").toEqual({ ok: false });
});

it("never follows a redirect, so a server's keys never reach another address", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const elsewhere = await serve((request, response) => { seen.push(request.headers); response.writeHead(405).end(); });
  const moved = await serve((_request, response) => { response.writeHead(307, { location: `${elsewhere}/mcp` }).end(); });
  const answer = await initializeAnswer({ type: "http", url: `${moved}/mcp`, headers: { "x-api-key": "key-value-1", authorization: "Bearer token-1" } }, { timeoutMs: 10_000 });
  expect(seen).toEqual([]);
  expect(answer).toEqual({ ok: false, status: 307 });
});

it("accepts a modern-only 2026-07-28 server", async () => {
  const fake = await startFakeHttpMcp({ modern: true });
  try {
    expect(await initializeAnswer({ type: "http", url: fake.url, headers: {} }, { timeoutMs: 10_000 })).toEqual({ ok: true });
  } finally {
    await fake.close();
  }
});

/** Checks over servers whose addresses take a connection unless their host is in `down`; `tries` lists each try made. */
function addressesOf(options: { file?: string; servers?: Record<string, RemoteMcpSpec>; answer?: UrlAnswer; users?: typeof PAUL[]; judged?: (botId: string, name: string) => boolean; startedBy?: (name: string) => boolean } = {}) {
  const { users = [PAUL], judged = () => true, startedBy = () => true } = options;
  const all: Record<string, RemoteMcpSpec> = options.servers ?? { ...WIKI };
  const down = new Set<string>(), tries: string[] = [], told: string[] = [], probed: string[] = [], reach: string[][] = [];
  let clock = 1_000, held: Promise<void> | undefined, onTry = (_patient: boolean) => {};
  const checks = createMcpUrlChecks({
    servers: () => all, users: (name) => (startedBy(name) ? users : []), tell: (text) => told.push(text), now: () => clock, ...(options.file ? { file: options.file } : {}),
    reachChanged: () => { reach.push(checks.offFor("wiki")); },
    probe: async (name) => { probed.push(name); return options.answer ?? { ok: true }; },
    addresses: {
      judged: (bot, name) => judged(bot.id, name),
      connects: async (server, patient) => {
        const host = new URL(server.url).hostname;
        tries.push(`${patient ? "patient" : "brief"} ${host}`);
        onTry(patient);
        const open = !down.has(host);
        if (patient) await held;
        return open;
      },
    },
  });
  /** A message to the bot: what its turn mounts. */
  const message = async (bot = PAUL) => { await checks.prepare(Object.keys(all), bot); return Object.keys(checks.usable(bot, { ...all })); };
  return { all, checks, down, tries, told, probed, reach, message, tick: (ms: number) => { clock += ms; }, hold: (until: Promise<void>) => { held = until; }, beforeTry: (run: typeof onTry) => { onTry = run; } };
}
const HOST = "wiki.example.test";
const at = (url: string): RemoteMcpSpec => ({ type: "http", url, headers: {} });

it("leaves out a server whose address takes no connection, and has it back in the very message after it answers", async () => {
  const { checks, down, told, probed, tries, message } = addressesOf();
  down.add(HOST);
  expect(await message(), "nothing is left out before a failure").toEqual(["wiki"]);
  expect(tries).toEqual([]);
  checks.engineFailed(["wiki"]);
  await checks.settled();
  expect(probed, "no request goes to an address that takes no connection").toEqual([]);
  expect(await message()).toEqual([]);
  expect(checks.off(PAUL, ["wiki"])).toEqual([{ name: "wiki", error: UNREACHABLE, unreachable: true }]);
  expect(checks.offFor("wiki")).toEqual(["paul"]);
  expect(told).toEqual(["The Wiki tool can't be reached, so it's off for now. It comes back on its own once it answers."]);
  await checks.settled();
  expect(tries, "tried briefly before the message, patiently behind it").toEqual([`patient ${HOST}`, `brief ${HOST}`, `patient ${HOST}`]);
  down.clear();
  expect(await message()).toEqual(["wiki"]);
  expect(checks.off(PAUL, ["wiki"])).toEqual([]);
});

it("tells the lists that show it once when a server goes away and once when it is back", async () => {
  const { checks, down, message, reach } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  for (let sent = 0; sent < 3; sent += 1) { await message(); await checks.settled(); }
  expect(reach, "they read the new state").toEqual([["paul"]]);
  down.clear();
  for (let sent = 0; sent < 3; sent += 1) await message();
  expect(reach).toEqual([["paul"], []]);
});

it("tells them too when an address that is back turns out to be no MCP endpoint, and when it has become one", async () => {
  const answer: UrlAnswer = { ok: false, status: 405 };
  const { checks, down, message, reach, tick } = addressesOf({ answer });
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  down.clear();
  await message();
  await checks.settled();
  expect(reach).toEqual([["paul"], [], ["paul"]]);
  tick(RECHECK_NOT_MCP_MS);
  await message();
  await checks.settled();
  expect(reach, "nothing new").toHaveLength(3);
  Object.assign(answer, { ok: true });
  tick(RECHECK_NOT_MCP_MS);
  await message();
  await checks.settled();
  expect(reach.slice(3)).toEqual([[]]);
});

it("contacts no address again whose server was removed, blocked or moved during the brief try", async () => {
  for (const change of [(all: Record<string, RemoteMcpSpec>) => { delete all.wiki; }, (all: Record<string, RemoteMcpSpec>) => { all.wiki = at("https://moved.example.test/"); }]) {
    const { all, checks, down, tries, told, message, beforeTry } = addressesOf();
    down.add(HOST);
    checks.checkAll();
    await checks.settled();
    beforeTry((patient) => { if (!patient) change(all); });
    await message();
    await checks.settled();
    expect(tries).toEqual([`patient ${HOST}`, `brief ${HOST}`]);
    expect(told).toEqual([]);
  }
});

it("tells once about a server that moved from one unreachable address to another during the brief try", async () => {
  const { all, checks, down, told, message, beforeTry } = addressesOf({ servers: { ...WIKI, other: at("https://moved.example.test/mcp") }, users: [PAUL, IRIS], judged: (botId, name) => name === "wiki" || botId === IRIS.id });
  down.add(HOST).add("moved.example.test");
  checks.checkAll();
  await checks.settled();
  beforeTry((patient) => { if (!patient) all.wiki = at("https://moved.example.test/wiki"); });
  for (let sent = 0; sent < 2; sent += 1) { expect(await message()).toEqual(["other"]); await checks.settled(); }
  expect(told).toEqual([unreachableNotice(["wiki"])]);
});

it("sends nothing to a server no bot starts when its address is back", async () => {
  const servers = { ...WIKI, unused: at(`https://${HOST}/unused`) };
  const { checks, down, message, probed } = addressesOf({ servers, startedBy: (name) => name === "wiki" });
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  down.clear();
  await message();
  await checks.settled();
  expect(probed).toEqual(["wiki"]);
});

it("checks the server of the turn that found its address back, though no bot's saved AI starts it", async () => {
  const answer: UrlAnswer = { ok: false, status: 405 };
  const { checks, down, message, tick } = addressesOf({ answer, startedBy: () => false });
  checks.changed(["wiki"]);
  await checks.settled();
  expect(await message()).toEqual([]);
  tick(RECHECK_AFTER_ENGINE_MS);
  down.add(HOST);
  checks.engineFailed(["wiki"], PAUL);
  await checks.settled();
  down.clear();
  Object.assign(answer, { ok: true });
  await message();
  await checks.settled();
  expect(Object.keys(checks.usable(PAUL, { ...WIKI }))).toEqual(["wiki"]);
});

it("keeps the notice about a server that is no MCP endpoint until some bot starts it", async () => {
  let started = false;
  const { checks, told, message, tick } = addressesOf({ answer: { ok: false, status: 405 }, startedBy: () => started });
  checks.changed(["wiki"]);
  await checks.settled();
  expect(told).toEqual([]);
  started = true;
  for (let sent = 0; sent < 2; sent += 1) { tick(RECHECK_NOT_MCP_MS); await message(); await checks.settled(); }
  expect(told).toHaveLength(1);
});

it("takes no name for a URL server that isn't one, not even one every object has", async () => {
  const { checks, tries, told } = addressesOf();
  expect(checks.offFor("constructor")).toEqual([]);
  expect(checks.off(PAUL, ["constructor"])).toEqual([]);
  checks.engineFailed(["constructor"]);
  checks.changed(["toString"]);
  await checks.prepare(["constructor"], PAUL);
  await checks.settled();
  expect([tries, told]).toEqual([[], []]);
});

it("keeps a server in on an engine's word alone: once its address takes a connection, a timeout, 401, 404 or 5xx leaves it in", async () => {
  for (const answer of [{ ok: false }, { ok: false, status: 401 }, { ok: false, status: 404 }, { ok: false, status: 503 }] as UrlAnswer[]) {
    const { checks, told, probed, message } = addressesOf({ answer });
    for (let turn = 0; turn < 3; turn += 1) {
      checks.engineFailed(["wiki"]);
      await checks.settled();
      expect(await message()).toEqual(["wiki"]);
    }
    expect(told).toEqual([]);
    expect(probed).toEqual(["wiki"]);
  }
});

it("a server back at its address stays in though it then answers nothing, and one that is no MCP endpoint is still found out", async () => {
  const silent = addressesOf({ answer: { ok: false } }), page = addressesOf({ answer: { ok: false, status: 405 } });
  for (const { checks, down, message } of [silent, page]) {
    down.add(HOST);
    checks.checkAll();
    await checks.settled();
    expect(await message()).toEqual([]);
    down.clear();
    await message();
    await checks.settled();
  }
  expect(await silent.message()).toEqual(["wiki"]);
  expect(await page.message()).toEqual([]);
  expect(page.checks.off(PAUL, ["wiki"])[0]).not.toHaveProperty("unreachable");
});

it("a brief try that misses costs one message: the patient one behind it brings the server back", async () => {
  const { checks, down, told, message, beforeTry, hold } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  let finish = () => {};
  hold(new Promise<void>((resolve) => { finish = resolve; }));
  beforeTry((patient) => { if (patient) down.clear(); });
  expect(await message()).toEqual([]);
  finish();
  await checks.settled();
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "back before the next message even starts").toEqual(["wiki"]);
  expect(told).toHaveLength(1);
});

it("a check that began before the server came back does not leave it out again", async () => {
  const { checks, down, message, tick, hold } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  let finish = () => {};
  hold(new Promise<void>((resolve) => { finish = resolve; }));
  expect(await message(), "its patient try goes on in the background").toEqual([]);
  tick(1);
  down.clear();
  expect(await message()).toEqual(["wiki"]);
  finish();
  await checks.settled();
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "the older check changes nothing").toEqual(["wiki"]);
  expect(await message()).toEqual(["wiki"]);
});

it("nor when the server came back in the same millisecond", async () => {
  const { checks, down, message, hold } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  let finish = () => {};
  hold(new Promise<void>((resolve) => { finish = resolve; }));
  expect(await message()).toEqual([]);
  down.clear();
  expect(await message()).toEqual(["wiki"]);
  finish();
  await checks.settled();
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "the older check changes nothing").toEqual(["wiki"]);
  expect(await message()).toEqual(["wiki"]);
});

it("a message waits for a patient try already under way, not for the engine's timeout", async () => {
  const { checks, down, message, hold } = addressesOf();
  let finish = () => {};
  hold(new Promise<void>((resolve) => { finish = resolve; }));
  down.add(HOST);
  checks.engineFailed(["wiki"]);
  const mounted = message();
  finish();
  expect(await mounted).toEqual([]);
});

it("leaves out every server at the address one engine report was about, and no other", async () => {
  const { checks, down, message, tries } = addressesOf({ servers: {
    wiki: at("https://apps.example.test/wiki"), notes: at("https://apps.example.test:443/notes"), other: at("https://apps.example.test:8443/mcp"),
  } });
  down.add("apps.example.test");
  checks.engineFailed(["wiki"]);
  await checks.settled();
  expect(tries).toHaveLength(1);
  expect(await message()).toEqual(["other"]);
});

it("offline, tells the person about all their servers in one line, once", async () => {
  const servers = { notes: at("https://notes.example.test/"), maps: at("https://maps.example.test/"), wiki: WIKI.wiki };
  const { checks, down, told, message } = addressesOf({ servers });
  for (const { url } of Object.values(servers)) down.add(new URL(url).hostname);
  checks.engineFailed(Object.keys(servers));
  await checks.settled();
  for (let sent = 0; sent < 5; sent += 1) { expect(await message()).toEqual([]); await checks.settled(); }
  expect(told).toEqual(["The Maps, Notes and Wiki tools can't be reached, so they're off for now. They come back on their own once they answer."]);
});

it("tells once per outage: not on a flapping link nor after a restart, and again once it had been back for a while", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-mcp-away-"));
  dirs.push(dir);
  const file = join(dir, "checks.json");
  const first = addressesOf({ file });
  const goAway = async ({ checks, down, message }: typeof first) => { down.add(HOST); checks.engineFailed(["wiki"]); await checks.settled(); expect(await message()).toEqual([]); await checks.settled(); };
  const comeBack = async ({ down, message }: typeof first) => { down.clear(); expect(await message()).toEqual(["wiki"]); };
  for (let flap = 0; flap < 4; flap += 1) { await goAway(first); await comeBack(first); first.tick(SAME_OUTAGE_MS - 1); }
  expect(first.told).toHaveLength(1);
  first.tick(1);
  await goAway(first);
  expect(first.told).toHaveLength(2);

  const restarted = addressesOf({ file });
  await goAway(restarted);
  expect(restarted.told).toEqual([]);
  expect(JSON.parse(readFileSync(file, "utf8")).told, "an earlier version reads these as 405 answers it told about").toEqual([]);
});

it("tells again after a restart when the server had been back for a while before it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-mcp-back-"));
  dirs.push(dir);
  const file = join(dir, "checks.json");
  const first = addressesOf({ file });
  first.down.add(HOST);
  first.checks.checkAll();
  await first.checks.settled();
  await first.message();
  first.down.clear();
  await first.message();
  first.tick(SAME_OUTAGE_MS);
  await first.message();
  const restarted = addressesOf({ file });
  restarted.down.add(HOST);
  restarted.checks.checkAll();
  await restarted.checks.settled();
  await restarted.message();
  expect([first.told.length, restarted.told.length]).toEqual([1, 1]);
});

it("says nothing about a server that is only starting together with the app", async () => {
  const { checks, down, told, message } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  down.clear();
  expect(await message()).toEqual(["wiki"]);
  expect(told).toEqual([]);
});

it("never tries or leaves out a server where its address can't be judged for any bot", async () => {
  const { checks, down, tries, message } = addressesOf({ judged: () => false, answer: { ok: false } });
  down.add(HOST);
  checks.checkAll();
  checks.engineFailed(["wiki"]);
  await checks.settled();
  expect(await message()).toEqual(["wiki"]);
  expect(tries).toEqual([]);
});

it("brings a server back that was left out once its address can no longer be judged", async () => {
  let plain = true;
  const { checks, down, message } = addressesOf({ judged: () => plain, answer: { ok: false } });
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  expect(await message()).toEqual([]);
  plain = false;
  expect(await message()).toEqual(["wiki"]);
  checks.changed(["wiki"]);
  await checks.settled();
  plain = true;
  expect(Object.keys(checks.usable(PAUL, { ...WIKI })), "nothing found before is remembered").toEqual(["wiki"]);
});

it("brings a server back when a try can't be made at all", async () => {
  const { checks, down, message, beforeTry } = addressesOf({ answer: { ok: false } });
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  expect(await message()).toEqual([]);
  await checks.settled();
  beforeTry(() => { throw new Error("no sockets left"); });
  expect(await message()).toEqual(["wiki"]);
});

it("leaves it out only for the bots it can be judged for, and says so only to them", async () => {
  const { checks, down, told, tries, message } = addressesOf({ users: [IRIS, PAUL], judged: (botId) => botId === PAUL.id, answer: { ok: false } });
  down.add(HOST);
  checks.engineFailed(["wiki"], IRIS);
  await checks.settled();
  const tried = tries.length;
  expect(await message(IRIS)).toEqual(["wiki"]);
  expect(checks.off(IRIS, ["wiki"])).toEqual([]);
  expect([told, tries.length], "her message neither waits nor tells").toEqual([[], tried]);
  expect(await message(PAUL)).toEqual([]);
  expect(checks.off(PAUL, ["wiki"])).toHaveLength(1);
  expect(told).toHaveLength(1);
  expect(checks.offFor("wiki")).toEqual([PAUL.id]);
  expect(checks.unreachable("wiki")).toBe(true);
});

it("a list that shows it as unreachable has it tried again, at most twice a minute", async () => {
  const { checks, down, tries, tick } = addressesOf();
  down.add(HOST);
  checks.checkAll();
  await checks.settled();
  checks.offFor("wiki");
  expect(tries).toHaveLength(1);
  tick(RETRY_LISTED_MS);
  down.clear();
  checks.offFor("wiki");
  await checks.settled();
  expect(tries).toHaveLength(2);
  expect(checks.offFor("wiki")).toEqual([]);
});
