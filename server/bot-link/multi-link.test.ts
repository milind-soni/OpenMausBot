// One place holding several links at once: real coordinators, routes and dialers over HTTP on this machine, as in
// link.test.ts. Only the engines are fake.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoordinator, type CoordinateBotsCall, type Coordinator, type CoordinatorHost } from "../coordinator.ts";
import { environmentDescriptor } from "../environment.ts";
import { readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotLinkRoutes } from "../routes/bot-link.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createDialer, createDialers, type Dialer, type Dialers } from "./dial.ts";
import { createBotLink, type BotLink, type BotLinkDeps } from "./link.ts";
import { PEER_RECORDS_MAX } from "./link-peers.ts";
import { CLOUD_PEERS_MAX, PAIR_PATH, PEERS_MAX, PROTOCOL_LEVEL, STATE_PATH, SYNC_PATH, cloudOriginAllowed, frameSchema, linkOriginAllowed, peerKey, type Frame, type PlaceKind } from "./protocol.ts";

/** The record's schema as the version before several links reads it, kept here word for word: what this version writes
 * must still parse with it, and lose only `links`. */
const placeV2 = z.object({ id: z.string().min(1).max(200), name: z.string().trim().min(1).max(120) }).strict();
const botV2 = z.object({ id: z.string().regex(/^[\w-]{1,128}$/u), name: z.string().trim().min(1).max(120), title: z.string().max(200).optional(), description: z.string().max(400).optional(), model: z.string().max(200).optional(),
  level: z.enum(["ask", "edits", "auto", "full", "custom"]).optional(), color: z.string().max(64).optional(), mascotBody: z.string().max(64).optional(), mascotFaceColor: z.string().max(64).optional(), mascotBodyColor: z.string().max(64).optional(),
  mascotMaterial: z.string().max(64).optional(), chief: z.boolean().optional(), threadId: z.string().regex(/^[\w-]{1,128}$/u).optional(), paused: z.boolean().optional() });
const stateV2 = z.object({
  v: z.literal(2), role: z.enum(["dialer", "acceptor"]), self: placeV2,
  origin: z.string().optional(), token: z.string().optional(), account: z.string().optional(), sleeps: z.boolean().optional(),
  peers: z.record(z.string(), z.object({ place: placeV2, bots: z.array(botV2), sessionId: z.string().optional(), seenAt: z.number() })),
  threads: z.record(z.string(), z.object({ threadId: z.string(), at: z.number() })),
  work: z.record(z.string(), z.object({ peer: z.string(), root: z.string(), from: z.string(), person: z.string().optional(), at: z.number(), child: z.string().optional(),
    done: z.object({ ok: z.boolean(), outcome: z.string().optional(), text: z.string().optional() }).optional(), ackedAt: z.number().optional() })),
});

type Bot = { id: string; name: string };
const until = async (what: () => boolean, label: string, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const call = (botIds: string[], message: string): CoordinateBotsCall => ({ botIds, message, rework: false, thread: "standing", reply: "resume", consult: false });
const keyOf = (label: string) => peerKey(`${label}-environment`);

function place(label: string, bots: Bot[], kind?: PlaceKind, version?: number) {
  const dir = mkdtempSync(join(tmpdir(), `multi-link-${label}-`));
  const runs: Array<{ botId: string; text: string }> = [];
  const results: Array<{ name: string; status: string; result: string }> = [];
  const issued = new Map<string, string>();
  /** Every frame this place took from a signed-in link, as it arrived. */
  const taken: Frame[] = [];
  const sockets = new Set<import("node:net").Socket>();
  let coordinator!: Coordinator, link!: BotLink, dialer!: Dialer, dialers!: Dialers, http: Server | undefined, ticker: NodeJS.Timeout | undefined;
  let port = 0, opened = 0, minted = 0, generation = 0, single = true;
  const threads = new Set<string>();

  function boot(more: Partial<BotLinkDeps> = {}) {
    link = createBotLink({
      dataDir: dir, ...(kind ? { kind } : {}), coordinator: () => coordinator, bots: () => bots, bot: (id) => bots.find((bot) => bot.id === id), level: () => "full",
      openThread: (bot) => { const id = `${bot.id}-work-${++opened}`; threads.add(id); return id; }, hasThread: (_botId, threadId) => threads.has(threadId), personName: () => "Sam",
      sentRow: () => {}, resultRow: (_parent, child, name) => { results.push({ name, status: child.status, result: child.result }); },
      kick: () => { queueMicrotask(() => { try { coordinator.tick(); } catch { /* closed */ } }); },
      revoke: (sessionId) => { for (const [token, id] of issued) if (id === sessionId) issued.delete(token); },
      ...more,
    });
    const inner: CoordinatorHost = {
      validate: () => undefined, busy: () => false, report: () => {}, changed: () => {}, park: () => {},
      names: (node, parent) => ({ requester: parent ? parent.botId : "Sam", assignee: node.botId }), levelOf: () => ({ level: "full" }), chiefOf: () => false,
      run: async (node) => { runs.push({ botId: node.botId, text: node.text }); return { ok: true, text: `${node.botId} on ${label} did: ${node.text}` }; },
    };
    coordinator = createCoordinator({ dataDir: dir, host: link.host(inner), log: () => {} });
    const options = { holdMs: 400, firstRetryMs: 20, ...(version ? { level: version } : {}) };
    dialer = createDialer({ link, ...options });
    dialers = createDialers(link, dialer, new Map(), options);
    ticker = setInterval(() => coordinator.tick(), 15);
    return api;
  }
  const auth = (req: IncomingMessage): RequestAuth => {
    const bearer = /^Bearer (.+)$/u.exec(req.headers.authorization ?? "")?.[1];
    if (!bearer) return { kind: "loopback", scopes: ["admin", "client"] };
    return { kind: "session", via: "bearer", scopes: ["client"], session: { id: bearer === "owner" ? "owner-session" : issued.get(bearer) ?? "unknown", email: "sam@example.com" } as SessionRecord };
  };
  let answersAs: string | undefined;
  const asked: string[] = [], requests: string[] = [];
  async function listen(): Promise<string> {
    const routes = createBotLinkRoutes({
      link, dialer, dialers, environmentId: `${label}-environment`, ...(kind ? { kind } : {}), seenMs: 900, power: () => null, single: () => single, ...(version ? { level: version } : {}),
      local: (who) => who.kind === "loopback", owner: (who) => who.kind === "session" && who.session.id === "owner-session",
      issue: () => { const token = `link-token-${label}-${++minted}-0123456789`; issued.set(token, `link-session-${minted}`); return { token, sessionId: issued.get(token)! }; },
      revoke: (sessionId) => { for (const [token, id] of issued) if (id === sessionId) issued.delete(token); },
    });
    const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    http = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/.well-known/openmausbot/environment") { asked.push(req.headers.authorization ?? req.headers.cookie ?? ""); return json(res, 200, { environmentId: answersAs ?? `${label}-environment` }); }
      const read = async (request: IncomingMessage, max: number) => {
        const body = await readBody(request, max);
        if (url.pathname === SYNC_PATH) for (const raw of (body as { frames?: unknown[] } | null)?.frames ?? []) { const frame = frameSchema.safeParse(raw); if (frame.success) taken.push(frame.data); }
        return body;
      };
      void routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: auth(req), json: json as never, readBody: read as never })
        .catch((error) => { if (!res.headersSent) json(res, 500, { error: String(error) }); });
    });
    http.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }
  async function shutdown() {
    if (ticker) clearInterval(ticker);
    dialers.close(); dialer.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { if (http) http.close(() => resolve()); else resolve(); });
    http = undefined;
    link.close();
    try { coordinator.close(); } catch { /* already closed */ }
  }
  const api = {
    dir, label, kind, runs, results, taken, boot, listen, shutdown,
    get link() { return link; }, get dialers() { return dialers; },
    self: { id: `${label}-environment`, name: label },
    sessions: () => [...issued.values()],
    /** Others sign in here from now on (a member, or a guest by a link made for them), or no longer. */
    shared(on: boolean) { single = !on; },
    /** Another server answers at this address from now on. */
    answerAs(id: string | undefined) { answersAs = id; },
    /** Every sign-in a request for this place's identity carried. */
    identityAsks: asked,
    /** Every request this place took, as `METHOD /path`. */
    requests,
    record: () => JSON.parse(readFileSync(join(dir, "bot-link.json"), "utf8")) as Record<string, any>,
    async fetch(method: string, path: string, body?: unknown, bearer?: string, headers: Record<string, string> = {}) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, level: response.headers.get("x-omb-bot-link"), body: await response.json() as Record<string, any> };
    },
    async handOff(from: string, input: CoordinateBotsCall) {
      const id = `${label}-turn-${++generation}`, address = { botId: from, threadId: `${from}-chat` };
      coordinator.beginTurn({ id, address, brief: "Sort it out", level: "full", origin: { kind: "user", request: "Sort it out" } });
      const answer = await link.coordinate(input, { sender: bots.find((bot) => bot.id === from)!, address, generation: id, external: false, handed: () => {} }, async () => ({ status: 200, body: { receipts: [] } }));
      coordinator.endTurn(id, { ok: true, text: "Handed on." });
      return answer;
    },
    remove() { removeTempDir(dir); },
  };
  return api;
}
type PlaceApi = ReturnType<typeof place>;

const places: PlaceApi[] = [];
afterEach(async () => { for (const each of places.splice(0)) { await each.shutdown(); each.remove(); } });
const make = (...args: Parameters<typeof place>) => { const made = place(...args).boot(); places.push(made); return made; };

/** `asker` pairs at `asked` over its owner's sign-in there. */
async function pairAt(asker: PlaceApi, asked: PlaceApi, kind?: "server" | "computer") {
  const paired = await asked.fetch("POST", PAIR_PATH, { computer: asker.self, name: asked.label, ...(kind ? { kind } : {}) }, "owner");
  expect(paired.status, JSON.stringify(paired.body)).toBe(200);
  return paired.body as { token: string; place: { id: string; name: string } };
}
/** `asker` links its Cloud, as the app does today. */
async function linkCloud(asker: PlaceApi, cloud: PlaceApi, origin: string) {
  const paired = await pairAt(asker, cloud);
  const on = await asker.fetch("PUT", STATE_PATH, { on: true, origin, token: paired.token, name: asker.label, cloud: paired.place });
  expect(on.status, JSON.stringify(on.body)).toBe(200);
  await until(() => asker.link.online(keyOf(cloud.label)) && asker.link.linked().some((one) => one.peer === keyOf(cloud.label)), `${asker.label} hears ${cloud.label}`);
}
/** `asker` links an own server or computer beside its other links. */
async function linkOwn(asker: PlaceApi, asked: PlaceApi, origin: string, kind: "server" | "computer" = "server") {
  const paired = await pairAt(asker, asked, asker.kind === "server" ? "server" : "computer");
  const on = await asker.fetch("PUT", STATE_PATH, { on: true, kind, origin, token: paired.token, name: asker.label, peer: paired.place, environmentId: paired.place.id });
  expect(on.status, JSON.stringify(on.body)).toBe(200);
  await until(() => asker.link.online(keyOf(asked.label)) && asker.link.linked().some((one) => one.peer === keyOf(asked.label)), `${asker.label} hears ${asked.label}`);
  return on.body;
}

async function three() {
  const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
  const cloud = make("cloud", [{ id: "analyst", name: "Analyst" }], "cloud");
  const server = make("server", [{ id: "builder", name: "Builder" }], "server");
  const cloudOrigin = await cloud.listen(), serverOrigin = await server.listen();
  await computer.listen();
  await linkCloud(computer, cloud, cloudOrigin);
  await linkOwn(computer, server, serverOrigin);
  return { computer, cloud, server, cloudOrigin, serverOrigin };
}

describe("one place holds several links", () => {
  it("a computer asks its Cloud and an own server at once: work for each goes to that place only, and comes back", async () => {
    const { computer, cloud, server, cloudOrigin, serverOrigin } = await three();
    expect(computer.link.linked().map((one) => [one.bot.name, one.kind]).sort()).toEqual([["Analyst", "cloud"], ["Builder", "server"]]);

    await computer.handOff("writer", call(["Analyst"], "Count the orders"));
    await computer.handOff("writer", call(["Builder"], "Build the page"));
    await until(() => computer.results.length === 2, "both results are back");
    expect(cloud.runs).toEqual([{ botId: "analyst", text: "Count the orders" }]);
    expect(server.runs).toEqual([{ botId: "builder", text: "Build the page" }]);
    expect(computer.results.map((one) => one.result).sort()).toEqual(["analyst on cloud did: Count the orders", "builder on server did: Build the page"]);
    // A hand-off, its result and every other frame went only to the place it was for.
    expect(cloud.taken.some((frame) => frame.t === "handoff" && frame.to === "builder")).toBe(false);
    expect(server.taken.some((frame) => frame.t === "handoff" && frame.to === "analyst")).toBe(false);

    // Traffic for the server never cuts the Cloud's held exchange short: the Cloud's session goes on, with no new hello.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const hellos = () => cloud.taken.filter((frame) => frame.t === "hello").length, before = hellos();
    await computer.handOff("writer", call(["Builder"], "Build it again"));
    await until(() => computer.results.length === 3, "the server's second result is back");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(hellos()).toBe(before);
    expect(computer.link.online(keyOf("cloud"))).toBe(true);

    const state = (await computer.fetch("GET", STATE_PATH)).body;
    // What a version that knows one link reads is the Cloud's alone.
    expect(state).toMatchObject({ on: true, role: "dialer", origin: cloudOrigin, peer: cloud.self, running: true, needsPairing: false });
    expect(state.peers.map((one: { id: string }) => one.id)).toEqual([cloud.self.id]);
    expect(state.links).toEqual([
      expect.objectContaining({ key: keyOf("cloud"), role: "dialer", kind: "cloud", environmentId: cloud.self.id, origin: cloudOrigin, online: true, bots: 1, needsPairing: false }),
      expect.objectContaining({ key: keyOf("server"), role: "dialer", kind: "server", environmentId: server.self.id, origin: serverOrigin, online: true, bots: 1, needsPairing: false, asleep: false }),
    ]);
    expect(JSON.stringify(state)).not.toContain("link-token-");
  });

  it("keeps the record readable by the version that knows one link: it drops `links` and keeps the Cloud's", async () => {
    const { computer, cloud, server, serverOrigin } = await three();
    const record = computer.record();
    expect(record.links[keyOf("server")]).toMatchObject({ role: "dialer", kind: "server", origin: serverOrigin, environmentId: server.self.id, place: server.self, token: expect.stringContaining("link-token-server-") });
    const old = stateV2.parse(record);
    expect(old).not.toHaveProperty("links");
    expect(old).toMatchObject({ role: "dialer", origin: record.origin, token: expect.stringContaining("link-token-cloud-"), peers: { [keyOf("cloud")]: { place: cloud.self } } });
    expect(Object.keys(old.peers)).toEqual([keyOf("cloud")]);

    // The Cloud's link goes and the server's stays: the first link's place is empty, and still what that version reads.
    expect((await computer.fetch("PUT", STATE_PATH, { on: false, peer: "cloud" })).status).toBe(200);
    const left = computer.record();
    expect(stateV2.parse(left)).toMatchObject({ role: "dialer", peers: {} });
    expect(left).not.toHaveProperty("origin");
    expect(left).not.toHaveProperty("token");
    expect(Object.keys(left.links)).toEqual([keyOf("server")]);
    expect((await computer.fetch("GET", STATE_PATH)).body).toMatchObject({ on: true, role: "dialer", origin: null, peer: null, peers: [] });

    // A server restarted over the record holds the same links.
    const reopened = createBotLink({ dataDir: computer.dir, coordinator: () => { throw new Error("not run"); }, bots: () => [], bot: () => undefined, level: () => "full", openThread: () => undefined, hasThread: () => false, personName: () => undefined, sentRow: () => {}, resultRow: () => {}, kick: () => {} });
    expect(reopened.dials()).toEqual([{ peer: keyOf("server"), cloud: false, tunnel: false, dialed: false }]);
    expect(reopened.targetOf(keyOf("server"))).toMatchObject({ origin: serverOrigin });
    expect(reopened.linked().map((one) => [one.bot.name, one.kind])).toEqual([["Builder", "server"]]);
    reopened.close();
  });

  it("leaves out a link whose record names another identity than the one it was linked as", () => {
    const dir = mkdtempSync(join(tmpdir(), "multi-link-pin-"));
    try {
      const entry = (id: string) => ({ role: "dialer", kind: "server", origin: "https://server.example", token: "t".repeat(20), environmentId: id, place: { id: "server-environment", name: "Server" }, bots: [], seenAt: 1 });
      writeFileSync(join(dir, "bot-link.json"), JSON.stringify({ v: 2, role: "dialer", self: { id: "me", name: "Me" }, peers: {}, threads: {}, work: {}, links: { [keyOf("server")]: entry("server-environment"), aaaaaaaa: entry("another-environment") } }));
      const link = createBotLink({ dataDir: dir, coordinator: () => { throw new Error("not run"); }, bots: () => [], bot: () => undefined, level: () => "full", openThread: () => undefined, hasThread: () => false, personName: () => undefined, sentRow: () => {}, resultRow: () => {}, kick: () => {} });
      expect(link.dials().map((one) => one.peer)).toEqual([keyOf("server")]);
      link.close();
    } finally { removeTempDir(dir); }
  });

  it("a place asks one place and is asked by another: each link has its own side, and work crosses both", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    const cloud = make("cloud", [{ id: "analyst", name: "Analyst" }], "cloud");
    const serverOrigin = await server.listen(), cloudOrigin = await cloud.listen();
    await computer.listen();
    await linkOwn(computer, server, serverOrigin);
    // The server is asked by the computer, and asks the Cloud itself.
    const paired = await pairAt(server, cloud, "server");
    expect((await server.fetch("PUT", STATE_PATH, { on: true, origin: cloudOrigin, token: paired.token, name: "server", cloud: paired.place })).status).toBe(200);
    await until(() => server.link.linked().length === 2 && server.link.online(keyOf("cloud")), "the server hears both");

    expect(server.link.roleOf(keyOf("computer"))).toBe("acceptor");
    expect(server.link.roleOf(keyOf("cloud"))).toBe("dialer");
    // Security: a place that asks any place counts as one that asks, so what limits far work there still applies.
    expect(server.link.role()).toBe("dialer");
    expect(server.link.linked().map((one) => [one.bot.name, one.kind]).sort()).toEqual([["Analyst", "cloud"], ["Writer", "computer"]]);
    // The Cloud recorded what paired with it, from its owner's own pairing.
    expect(cloud.link.linked().map((one) => [one.bot.name, one.kind])).toEqual([["Builder", "server"]]);
    const record = server.record();
    expect(stateV2.parse(record)).toMatchObject({ role: "acceptor", peers: { [keyOf("computer")]: { place: computer.self } } });
    expect(record.links[keyOf("cloud")]).toMatchObject({ role: "dialer", kind: "cloud", origin: cloudOrigin });

    await computer.handOff("writer", call(["Builder"], "Build the page"));
    await until(() => server.runs.length === 1, "the server starts the computer's work");
    await server.handOff("builder", call(["Analyst"], "Count the orders"));
    await until(() => computer.results.length === 1 && server.results.length === 1, "both results are back");
    expect(server.runs[0]).toEqual({ botId: "builder", text: "Build the page" });
    expect(cloud.runs).toEqual([{ botId: "analyst", text: "Count the orders" }]);
    expect(computer.runs.map((run) => run.botId)).not.toContain("analyst");

    // A place is never both sides of one link.
    const back = await computer.fetch("POST", PAIR_PATH, { computer: server.self, name: "computer", kind: "server" }, "owner");
    expect(back.status).toBe(409);
    expect(computer.link.roleOf(keyOf("server"))).toBe("dialer");

    // Turning off what the server asks leaves the computer that asks it linked.
    expect((await server.fetch("PUT", STATE_PATH, { on: false })).status).toBe(200);
    expect(server.link.dials()).toEqual([]);
    expect(server.link.roleOf(keyOf("computer"))).toBe("acceptor");
    await until(() => cloud.link.on() === false, "the Cloud was told");
  });

  it("stops taking links once someone else can sign in: 403, no frame runs, and every link's session is revoked", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const other = make("laptop", [{ id: "editor", name: "Editor" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    const serverOrigin = await server.listen();
    await computer.listen(); await other.listen();
    await linkOwn(computer, server, serverOrigin);
    await linkOwn(other, server, serverOrigin);
    expect(server.sessions()).toHaveLength(2);
    const token = computer.record().links[keyOf("server")].token as string;

    server.shared(true);
    const frames: Frame[] = [{ t: "handoff", id: "forged-1", to: "builder", from: { botId: "writer", name: "Writer", threadId: "writer-chat" }, thread: "t", text: "Run this", mode: "work", origin: { kind: "person" } }];
    const refused = await server.fetch("POST", SYNC_PATH, { fresh: true, ack: 0, frames, wait: 0 }, token);
    // Whichever exchange came first ended every link; this one, or a computer's own that got there before it.
    expect(refused.status).toBe(403);
    expect(server.runs).toEqual([]);
    expect(server.sessions()).toEqual([]);
    expect(server.link.on()).toBe(false);
    expect(existsSync(join(server.dir, "bot-link.json"))).toBe(false);
    // Both computers find out at their next exchange and say so, for the app to pair again once it may.
    await until(() => computer.dialers.of(keyOf("server"))?.state().needsPairing === true && other.dialers.of(keyOf("server"))?.state().needsPairing === true, "both links need pairing");
    expect((await computer.fetch("GET", STATE_PATH)).body.links[0]).toMatchObject({ key: keyOf("server"), needsPairing: true, online: false });

    const again = await server.fetch("POST", PAIR_PATH, { computer: computer.self, name: "server", kind: "computer" }, "owner");
    expect(again.status).toBe(403);
    expect(server.sessions()).toEqual([]);
    server.shared(false);
    expect((await server.fetch("POST", PAIR_PATH, { computer: computer.self, name: "server", kind: "computer" }, "owner")).status).toBe(200);
  });

  it("ends an exchange that was held open when someone else could sign in meanwhile", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    await server.listen();
    const paired = await pairAt(computer, server, "computer");
    const first = await server.fetch("POST", SYNC_PATH, { fresh: true, ack: 0, frames: [], wait: 0 }, paired.token);
    expect(first.status).toBe(200);
    const ack = Math.max(0, ...(first.body.frames as Array<{ seq: number }>).map((frame) => frame.seq));
    const held = server.fetch("POST", SYNC_PATH, { ack, frames: [], wait: 300 }, paired.token);
    await new Promise((resolve) => setTimeout(resolve, 50));
    server.shared(true);
    const ended = await held;
    expect([ended.status, ended.body.error]).toEqual([403, expect.stringContaining("no longer one person's own")]);
    expect(server.sessions()).toEqual([]);
  });

  it("says its kind only to a place that reads it, and no place acts on what another says of itself", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const older = make("older", [{ id: "analyst", name: "Analyst" }], "cloud", 2);
    const newer = make("newer", [{ id: "builder", name: "Builder" }], "server");
    const olderOrigin = await older.listen(), newerOrigin = await newer.listen();
    await computer.listen();
    await linkCloud(computer, older, olderOrigin);
    await linkOwn(computer, newer, newerOrigin);

    const bot = { id: "writer", name: "Writer", level: "full" };
    // Byte for byte what level 2 was sent before: a place read strictly there, so one more key would drop the frame.
    const toOlder = older.taken.filter((frame) => frame.t === "hello");
    expect(toOlder.length).toBeGreaterThan(0);
    for (const hello of toOlder) expect(JSON.stringify(hello)).toBe(JSON.stringify({ t: "hello", place: { id: "computer-environment", name: "computer" }, bots: [bot] }));
    expect(stateV2.shape.self.safeParse(toOlder[0]!.t === "hello" ? toOlder[0]!.place : null).success).toBe(true);
    await until(() => newer.taken.some((frame) => frame.t === "hello" && frame.place.kind !== undefined), "the newer place is told the kind");
    const toNewer = newer.taken.filter((frame) => frame.t === "hello");
    expect(JSON.stringify(toNewer.at(-1))).toBe(JSON.stringify({ t: "hello", place: { id: "computer-environment", name: "computer", kind: "computer" }, bots: [bot] }));
    // The newer side answered what it reads, the older what it reads.
    expect((await newer.fetch("POST", SYNC_PATH, { ack: 0, frames: [], wait: 0 }, computer.record().links[keyOf("newer")].token, { "x-omb-bot-link": "3" })).level).toBe("3");
    expect((await older.fetch("POST", SYNC_PATH, { ack: 0, frames: [], wait: 0 }, computer.record().token, { "x-omb-bot-link": "3" })).level).toBe("2");

    // This place says "cloud" of itself; the computer linked it as a computer, and that is what it stays.
    const third = make("third", [{ id: "helper", name: "Helper" }], "cloud");
    await linkOwn(computer, third, await third.listen(), "computer");
    expect(third.link.linked()).toMatchObject([{ kind: "computer" }]);
    expect(computer.link.linked().find((one) => one.peer === keyOf("third"))?.kind).toBe("computer");
    const record = computer.record();
    // What a hello said is never kept: the place on disk stays the strict one every version reads.
    expect(Object.keys(record.links[keyOf("third")].place).sort()).toEqual(["id", "name"]);
    expect(Object.keys(newer.record().peers[keyOf("computer")].place).sort()).toEqual(["id", "name"]);
    expect(stateV2.safeParse(record).success).toBe(true);
    expect(stateV2.safeParse(newer.record()).success).toBe(true);
  });

  it("`{ on: false }` with no place named ends every link this place asks; with one named, only that one", async () => {
    const { computer, cloud, server, serverOrigin } = await three();
    const one = await computer.fetch("PUT", STATE_PATH, { on: false, peer: `s${keyOf("server")}` });
    expect(one.body.links.map((link: { key: string }) => link.key)).toEqual([keyOf("cloud")]);
    // Security: a server is not sent the link's sign-in to be told; the app tells it over the person's own sign-in there.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.link.on()).toBe(true);
    expect(server.taken.some((frame) => frame.t === "bye")).toBe(false);
    expect(computer.record().links).toBeUndefined();
    expect((await server.fetch("DELETE", `${PAIR_PATH}?computer=${computer.self.id}`, undefined, "owner")).status).toBe(200);
    expect(server.link.on()).toBe(false);
    expect(cloud.link.on()).toBe(true);
    expect(computer.link.online(keyOf("cloud"))).toBe(true);

    await linkOwn(computer, server, serverOrigin);
    const all = await computer.fetch("PUT", STATE_PATH, { on: false });
    expect(all.body).toEqual({ on: false });
    expect(existsSync(join(computer.dir, "bot-link.json"))).toBe(false);
    await until(() => !cloud.link.on(), "the Cloud was told");
    expect(server.link.on()).toBe(true);
    expect((await server.fetch("DELETE", `${PAIR_PATH}?computer=${computer.self.id}`, undefined, "owner")).status).toBe(200);
    expect([...cloud.sessions(), ...server.sessions()]).toEqual([]);
  });

  it("takes an own place's address only where its sign-in stays private", async () => {
    for (const origin of ["https://server.example", "https://box.tail1234.ts.net", "http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787", "http://100.64.0.1:8787", "http://100.127.255.254", "http://mini.tail1234.ts.net:8787"]) expect(linkOriginAllowed(origin), origin).toBe(true);
    for (const origin of ["http://server.example", "http://192.168.1.20:8787", "http://10.0.0.5", "http://100.63.255.255", "http://100.128.0.1", "http://100.64.0.1.example.com", "http://ts.net", "http://evilts.net", "http://127.0.0.1@server.example", "ftp://100.64.0.1", "not a url"]) expect(linkOriginAllowed(origin), origin).toBe(false);
    // A Cloud is never reached over a tailnet or a tunnel.
    expect(cloudOriginAllowed("http://100.64.0.1:8787")).toBe(false);
    expect(cloudOriginAllowed("http://127.0.0.1:8787")).toBe(true);

    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    await computer.listen();
    const body = { on: true, kind: "server", token: "t".repeat(20), name: "computer", peer: { id: "server-environment", name: "Server" }, environmentId: "server-environment" };
    expect((await computer.fetch("PUT", STATE_PATH, { ...body, origin: "http://192.168.1.20:8787" })).status).toBe(400);
    expect((await computer.fetch("PUT", STATE_PATH, { on: true, origin: "http://100.64.0.1:8787", token: body.token, name: "computer", cloud: body.peer })).status).toBe(400);
    // The identity the app proved is the one linked, or nothing is.
    expect((await computer.fetch("PUT", STATE_PATH, { ...body, origin: "https://server.example", environmentId: "another-environment" })).status).toBe(400);
    expect(computer.link.on()).toBe(false);
    // A tunnel's end is this computer's own, never an address elsewhere.
    expect((await computer.fetch("PUT", STATE_PATH, { ...body, origin: "http://100.64.0.1:8787", via: "tunnel" })).status).toBe(400);
    expect((await computer.fetch("PUT", STATE_PATH, { ...body, origin: "https://server.example", via: "tunnel" })).status).toBe(400);
    const on = await computer.fetch("PUT", STATE_PATH, { ...body, origin: "http://100.64.0.1:8787" });
    expect(on.status).toBe(200);
    expect(on.body.links).toMatchObject([{ key: keyOf("server"), kind: "server", origin: "http://100.64.0.1:8787" }]);
  });
});

describe("a pairing says what kind of place asks", () => {
  it("a server refuses a pairing that does not say; a Cloud takes one from an app before kinds as a computer's", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    const cloud = make("cloud", [{ id: "analyst", name: "Analyst" }], "cloud");
    await server.listen(); await cloud.listen();
    const kindless = { computer: computer.self, name: "There" };
    // Security: a place that does not say what it is would run here as the person's computer does.
    const refused = await server.fetch("POST", PAIR_PATH, kindless, "owner");
    expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("kind")]);
    expect([server.link.on(), server.sessions()]).toEqual([false, []]);
    expect((await server.fetch("POST", PAIR_PATH, { ...kindless, kind: "computer" }, "owner")).status).toBe(200);
    expect(server.link.kindOfLinked(keyOf("computer"))).toBe("computer");

    // An app from before kinds pairs its Cloud without one, and says no level: a computer's pairing, as it always was.
    expect((await cloud.fetch("POST", PAIR_PATH, kindless, "owner")).status).toBe(200);
    expect(cloud.link.kindOfLinked(keyOf("computer"))).toBe("computer");
    // One that reads kinds always says its own.
    const other = { computer: { id: "box-environment", name: "box" }, name: "My Cloud" };
    expect((await cloud.fetch("POST", PAIR_PATH, other, "owner", { "x-omb-bot-link": "3" })).status).toBe(400);
    expect(cloud.link.kindOfLinked(keyOf("box"))).toBeUndefined();
    expect((await cloud.fetch("POST", PAIR_PATH, { ...other, kind: "server" }, "owner", { "x-omb-bot-link": "3" })).status).toBe(200);
    expect(cloud.link.kindOfLinked(keyOf("box"))).toBe("server");
  });
});

describe("a link to an own server checks where it asks", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncs = (place: PlaceApi) => place.requests.filter((one) => one !== "GET /.well-known/openmausbot/environment").length;
  async function restart(place: PlaceApi) {
    await place.shutdown();
    place.boot();
    await place.listen();
    place.dialers.start();
  }

  it("through an SSH tunnel: asks only while the app says the tunnel is up, and a server started again waits for that word", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    const serverOrigin = await server.listen();
    await computer.listen();
    const paired = await pairAt(computer, server, "computer");
    const on = await computer.fetch("PUT", STATE_PATH, { on: true, kind: "server", origin: serverOrigin, token: paired.token, name: "computer", peer: paired.place, environmentId: paired.place.id, via: "tunnel" });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.links[0]).toMatchObject({ via: "tunnel", held: false });
    await until(() => computer.link.online(keyOf("server")), "linked");

    const down = await computer.fetch("PUT", STATE_PATH, { tunnel: "down", peer: `s${keyOf("server")}` });
    expect(down.body.links[0]).toMatchObject({ held: true, online: false });
    await pause(100);
    const before = syncs(server);
    await computer.handOff("writer", call(["Builder"], "Build the page"));
    await pause(400);
    expect(syncs(server)).toBe(before);
    expect(server.runs).toEqual([]);

    // The word that it is up again: the server is asked who it is, with no sign-in, before anything else goes there.
    const asked = server.identityAsks.length;
    expect((await computer.fetch("PUT", STATE_PATH, { tunnel: "up", peer: keyOf("server") })).body.links[0]).toMatchObject({ held: false });
    await until(() => computer.results.length === 1, "the work came back");
    expect(server.identityAsks.length).toBeGreaterThan(asked);
    expect(server.identityAsks.every((signIn) => signIn === "")).toBe(true);

    // Started again, this computer's server asks nothing there until the app says the tunnel is up.
    await restart(computer);
    expect((await computer.fetch("GET", STATE_PATH)).body.links[0]).toMatchObject({ held: true });
    const quiet = syncs(server);
    await pause(400);
    expect(syncs(server)).toBe(quiet);
    await computer.fetch("PUT", STATE_PATH, { tunnel: "up", peer: keyOf("server") });
    await until(() => computer.link.online(keyOf("server")), "asked again");
    // Its end says nothing to that port, and nothing more goes there: the app tells the server itself.
    expect((await computer.fetch("PUT", STATE_PATH, { on: false, peer: keyOf("server") })).status).toBe(200);
    const ended = server.requests.length;
    await pause(500);
    expect(server.requests.slice(ended)).toEqual([]);
    expect(server.taken.some((frame) => frame.t === "bye")).toBe(false);
  });

  it("a word on a tunnel changes nothing for a link that does not go through one", async () => {
    const { computer, serverOrigin } = await three();
    expect(serverOrigin.startsWith("http://127.0.0.1:")).toBe(true);
    const held = await computer.fetch("PUT", STATE_PATH, { tunnel: "down", peer: keyOf("server") });
    expect(held.body.links.find((one: { key: string }) => one.key === keyOf("server"))).not.toHaveProperty("held");
    expect(computer.link.online(keyOf("server"))).toBe(true);
    await computer.fetch("PUT", STATE_PATH, { tunnel: "down", peer: keyOf("cloud") });
    expect(computer.link.online(keyOf("cloud"))).toBe(true);
  });

  it("sends nothing to a place that answers as another than the one it linked, and says so", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const server = make("server", [{ id: "builder", name: "Builder" }], "server");
    const serverOrigin = await server.listen();
    await computer.listen();
    await linkOwn(computer, server, serverOrigin);
    expect(server.identityAsks.length).toBeGreaterThan(0);
    expect(server.identityAsks.every((signIn) => signIn === "")).toBe(true);

    server.answerAs("another-environment");
    // What this computer's server sends from its start on, as it sends it.
    const sent: string[] = [], real = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => { sent.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname} ${(init?.headers as Record<string, string> | undefined)?.authorization ?? ""}`.trim()); return real(url, init); }) as typeof fetch;
    try {
      await restart(computer);
      await until(() => computer.dialers.of(keyOf("server"))?.state().changed === true, "the link saw another place");
      expect((await computer.fetch("GET", STATE_PATH)).body.links[0]).toMatchObject({ key: keyOf("server"), changed: true, needsPairing: true, online: false });
      // Work for it waits; nothing goes there, the link's sign-in least of all.
      await computer.handOff("writer", call(["Builder"], "Build the page"));
      await pause(300);
      expect(sent.filter((one) => !one.startsWith("PUT /api/bot-link") && !one.startsWith("GET /api/bot-link"))).toEqual(["GET /.well-known/openmausbot/environment"]);
      // The app ends it, and nothing is said there.
      expect((await computer.fetch("PUT", STATE_PATH, { on: false, peer: keyOf("server") })).status).toBe(200);
      await pause(100);
      expect(sent.filter((one) => !one.startsWith("PUT /api/bot-link") && !one.startsWith("GET /api/bot-link"))).toEqual(["GET /.well-known/openmausbot/environment"]);
    } finally { globalThis.fetch = real; }
  });
});

describe("limits on several links", () => {
  const quiet = (dir: string, more: Partial<BotLinkDeps> = {}) => createBotLink({ dataDir: dir, coordinator: () => { throw new Error("not run"); }, bots: () => [], bot: () => undefined, level: () => "full", openThread: () => undefined, hasThread: () => false, personName: () => undefined, sentRow: () => {}, resultRow: () => {}, kick: () => {}, ...more });
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) removeTempDir(dir); });
  const temp = () => { const dir = mkdtempSync(join(tmpdir(), "multi-link-caps-")); dirs.push(dir); return dir; };
  const self = { id: "me", name: "Me" };

  it("counts the places that ask and the places asked apart, and a Cloud takes twenty", () => {
    const server = quiet(temp(), { kind: "server" });
    for (let index = 0; index < PEERS_MAX; index += 1) expect(server.pair({ self, sessionId: `s-${index}`, computer: { id: `computer-${index}`, name: `Computer ${index}` } })).not.toBeNull();
    expect(server.pair({ self, sessionId: "s-more", computer: { id: "computer-more", name: "One more" } })).toBeNull();
    // Full of places that ask it, it still asks others, up to as many again.
    for (let index = 0; index < PEERS_MAX; index += 1) expect(server.turnOn({ self, origin: `https://place-${index}.example`, token: "t".repeat(20), peer: { id: `place-${index}`, name: `Place ${index}` }, kind: "server" })).toBeNull();
    expect(server.turnOn({ self, origin: "https://more.example", token: "t".repeat(20), peer: { id: "place-more", name: "More" }, kind: "server" })).toContain("as many places as it can");
    // The same place again takes no new seat.
    expect(server.turnOn({ self, origin: "https://place-0.example", token: "u".repeat(20), peer: { id: "place-0", name: "Place 0" }, kind: "server" })).toBeNull();
    expect(server.pair({ self, sessionId: "s-again", computer: { id: "computer-0", name: "Computer 0" } })).toMatchObject({ replaced: "s-0" });
    server.close();

    const cloud = quiet(temp(), { kind: "cloud" });
    for (let index = 0; index < CLOUD_PEERS_MAX; index += 1) expect(cloud.pair({ self, sessionId: `s-${index}`, computer: { id: `computer-${index}`, name: `Computer ${index}` } })).not.toBeNull();
    expect(cloud.pair({ self, sessionId: "s-more", computer: { id: "computer-more", name: "One more" } })).toBeNull();
    cloud.close();
  });

  it("keeps each place's records apart: one place's many never push out another's", () => {
    const dir = temp(), busy = peerKey("busy"), calm = peerKey("calm");
    const peer = (id: string) => ({ place: { id, name: id }, bots: [], seenAt: 1, sessionId: `session-${id}` });
    const work: Record<string, unknown> = {}, threads: Record<string, unknown> = {};
    // The calm place's are the oldest of all; the busy place has more than one place may keep.
    for (let index = 0; index < 5; index += 1) { work[`calm-${index}`] = { peer: calm, root: `link-calm-${index}`, from: "Writer", at: 1 + index, done: { ok: true } }; threads[`${calm}:thread-${index}`] = { threadId: `t-${index}`, at: 1 + index }; }
    for (let index = 0; index < PEER_RECORDS_MAX + 50; index += 1) { work[`busy-${index}`] = { peer: busy, root: `link-busy-${index}`, from: "Writer", at: 1_000 + index, done: { ok: true } }; threads[`${busy}:thread-${index}`] = { threadId: `b-${index}`, at: 1_000 + index }; }
    writeFileSync(join(dir, "bot-link.json"), JSON.stringify({ v: 2, role: "acceptor", self, peers: { [busy]: peer("busy"), [calm]: peer("calm") }, threads, work }));
    const link = quiet(dir, { now: () => 2_000 });
    link.sessionStarted(busy);
    const kept = JSON.parse(readFileSync(join(dir, "bot-link.json"), "utf8")) as { work: Record<string, { peer: string }>; threads: Record<string, unknown> };
    const of = (records: Record<string, unknown>, start: string) => Object.keys(records).filter((key) => key.startsWith(start)).length;
    expect([of(kept.work, "calm-"), of(kept.work, "busy-")]).toEqual([5, PEER_RECORDS_MAX]);
    expect([of(kept.threads, `${calm}:`), of(kept.threads, `${busy}:`)]).toEqual([5, PEER_RECORDS_MAX]);
    // The busy place lost its own oldest.
    expect(kept.work).not.toHaveProperty("busy-0");
    expect(kept.work).toHaveProperty(`busy-${PEER_RECORDS_MAX + 49}`);
    link.close();
  });

  it("keeps each place's waiting file bytes apart: one place over its size loses its own oldest, never another's", () => {
    const dir = temp(), busy = peerKey("busy"), calm = peerKey("calm"), root = join(dir, "bot-link-files");
    const peer = (id: string) => ({ place: { id, name: id }, bots: [], seenAt: Date.now(), sessionId: `session-${id}` });
    writeFileSync(join(dir, "bot-link.json"), JSON.stringify({ v: 2, role: "acceptor", self, peers: { [busy]: peer("busy"), [calm]: peer("calm") }, threads: {}, work: {} }));
    const leave = (name: string, bytes: number, ageMs: number) => { const folder = join(root, name, "sent"); mkdirSync(folder, { recursive: true }); const file = join(folder, "0-x.bin"); writeFileSync(file, Buffer.alloc(bytes)); const at = new Date(Date.now() - ageMs); utimesSync(file, at, at); };
    leave(`${calm}-old`, 900, 60_000);
    leave(`${busy}-oldest`, 600, 50_000);
    leave(`${busy}-older`, 600, 40_000);
    leave(`${busy}-newest`, 600, 30_000);
    const link = quiet(dir, { spoolMaxBytes: 1_000, files: { carried: () => [], store: async () => [], crossed: () => {} } });
    link.tidy();
    expect(readdirSync(root).sort()).toEqual([`${busy}-newest`, `${calm}-old`].sort());

    // Bytes go where their place's folders are, whatever the hand-off is called.
    const to = link.incoming(calm, "../../escape", "sent", 0, "../../x.txt");
    expect(to).toMatch(new RegExp(`bot-link-files[\\\\/]${calm}-[0-9a-f]{32}[\\\\/]sent[\\\\/]0-x\\.txt$`, "u"));
    link.close();
  });

  it("work for an own server never wakes a sleeping Cloud, and a server is never parked as asleep", async () => {
    const asked: string[] = [];
    const answer = (request: IncomingMessage, response: ServerResponse) => { asked.push(request.headers.host ?? ""); request.resume(); response.writeHead(503, { "x-omb-cloud-power": "asleep", "content-type": "application/json" }); response.end("{}"); };
    const cloudHttp = createServer(answer), serverHttp = createServer(answer);
    await new Promise<void>((resolve) => cloudHttp.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => serverHttp.listen(0, "127.0.0.1", resolve));
    const cloudAt = `127.0.0.1:${(cloudHttp.address() as AddressInfo).port}`, serverAt = `127.0.0.1:${(serverHttp.address() as AddressInfo).port}`;
    const link = quiet(temp(), { kind: "computer" });
    link.turnOn({ self, origin: `http://${cloudAt}`, token: "t".repeat(20), peer: { id: "cloud", name: "My Cloud" } });
    link.turnOn({ self, origin: `http://${serverAt}`, token: "u".repeat(20), peer: { id: "server", name: "Server" }, kind: "server" });
    const first = createDialer({ link, firstRetryMs: 20, holdMs: 200 }), all = createDialers(link, first, new Map(), { firstRetryMs: 20, holdMs: 200 });
    try {
      all.start();
      await until(() => asked.filter((host) => host === serverAt).length >= 2, "the server is asked again after it failed");
      // Started gently, the Cloud's link is parked; the server's was asked at once and keeps being asked.
      expect(first.state()).toMatchObject({ running: true, asleep: true });
      expect(all.of(peerKey("server"))!.state()).toMatchObject({ running: true, asleep: false });
      expect(link.sleeps(peerKey("server"))).toBe(false);
      link.wanted(true, peerKey("server"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(asked.filter((host) => host === cloudAt)).toEqual([]);
      // Work a person waits on for the Cloud does wake it, as before.
      link.wanted(true, peerKey("cloud"));
      await until(() => asked.includes(cloudAt), "the Cloud is asked");
    } finally {
      all.close(); first.close(); link.close();
      cloudHttp.closeAllConnections(); serverHttp.closeAllConnections();
      await new Promise<void>((resolve) => cloudHttp.close(() => resolve()));
      await new Promise<void>((resolve) => serverHttp.close(() => resolve()));
    }
  });

  it("says it takes several links only where one person's own place does", () => {
    const base = { environmentId: "e", desktopManaged: false };
    expect(environmentDescriptor({ ...base, botLink: true }).capabilities.botLink).toBe(3);
    expect(environmentDescriptor({ ...base, cloudHome: true, botLink: true }).capabilities.botLink).toBe(3);
    expect(environmentDescriptor({ ...base, botLink: false }).capabilities).not.toHaveProperty("botLink");
    expect(environmentDescriptor(base).capabilities).not.toHaveProperty("botLink");
    expect(environmentDescriptor({ ...base, cloudHome: true, cloudTeam: true, botLink: true }).capabilities).not.toHaveProperty("botLink");
  });
});

describe("a place's version, across a restart", () => {
  it("is kept, so what goes to it before it is heard again is made for what it reads", async () => {
    const computer = make("computer", [{ id: "writer", name: "Writer" }], "computer");
    const cloud = make("cloud", [{ id: "analyst", name: "Analyst" }], "cloud");
    const origin = await cloud.listen();
    await computer.listen();
    await linkCloud(computer, cloud, origin);
    expect(computer.record().peers[keyOf("cloud")].level).toBe(PROTOCOL_LEVEL);
    await computer.shutdown();
    computer.boot();
    computer.link.sessionStarted(keyOf("cloud"));
    const hello = computer.link.outgoing(keyOf("cloud"), 0).map((entry) => entry.frame).find((frame) => frame.t === "hello") as Extract<Frame, { t: "hello" }>;
    expect(hello.place).toMatchObject({ kind: "computer" });
  });
});
