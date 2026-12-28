// A server of the person's own links My Cloud itself, with a one-time pairing the owner's app got there
// (server/routes/bot-link.ts DIAL_PATH and the pairing's `invite`): real links, routes and dialers over HTTP on this
// machine, as in multi-link.test.ts. Only the sign-ins are stand-ins, one per kind of session.
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createCoordinator, type Coordinator, type CoordinatorHost } from "../coordinator.ts";
import { readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotLinkRoutes, inviteSessionUser, linkSessionRefusal, linkSessionUser } from "../routes/bot-link.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createDialer, createDialers, type Dialer, type Dialers } from "./dial.ts";
import { createLinkGrants } from "./link-grants.ts";
import { createBotLink, type BotLink } from "./link.ts";
import { COMMANDS_PATH, DIAL_PATH, INVITE_MS, PAIR_PATH, STATE_PATH, SYNC_PATH, frameSchema, peerKey, type Frame, type PlaceKind } from "./protocol.ts";

const until = async (what: () => boolean, label: string, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** The sign-ins a test presents by name, each a kind of session the routes must tell apart. */
const STANDING: Record<string, Partial<SessionRecord>> = {
  owner: {},
  script: { token: true },
  guest: { audience: "guest" },
  shareOwn: { audience: "own" },
  moving: { moveIn: "bot-1" },
  fixed: { fixedTerm: true },
};

// The Cloud stand-ins here answer over plain http on this machine, which a server takes only under this switch.
beforeAll(() => { process.env.OMB_TEST_LOOPBACK_CLOUD = "1"; });
afterAll(() => { delete process.env.OMB_TEST_LOOPBACK_CLOUD; });

/** `id`: the place's identity (its label's own by default), so one set up again at the same address answers as another. */
function place(label: string, kind: PlaceKind, id = `${label}-environment`) {
  const dir = mkdtempSync(join(tmpdir(), `link-dial-${label}-`));
  const bots = [{ id: `${label}-bot`, name: `${label} bot` }];
  /** Every sign-in this place issued, by its token. */
  const issued = new Map<string, Partial<SessionRecord> & { id: string }>();
  const taken: Frame[] = [], requests: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  let coordinator!: Coordinator, link!: BotLink, dialer!: Dialer, dialers!: Dialers, http: Server | undefined, ticker: NodeJS.Timeout | undefined;
  let port = 0, minted = 0, single = true, answersAs: string | undefined;
  const revoked: string[] = [];
  const grants = createLinkGrants({ dataDir: dir });

  link = createBotLink({
    dataDir: dir, kind, coordinator: () => coordinator, bots: () => bots, bot: (id) => bots.find((bot) => bot.id === id), level: () => "full",
    openThread: (bot) => `${bot.id}-work`, hasThread: () => true, personName: () => "Sam", sentRow: () => {}, resultRow: () => {},
    kick: () => { queueMicrotask(() => { try { coordinator.tick(); } catch { /* closed */ } }); },
    revoke: (sessionId) => { revoked.push(sessionId); for (const [token, one] of issued) if (one.id === sessionId) issued.delete(token); },
  });
  const inner: CoordinatorHost = {
    validate: () => undefined, busy: () => false, report: () => {}, changed: () => {}, park: () => {},
    names: (node, parent) => ({ requester: parent ? parent.botId : "Sam", assignee: node.botId }), levelOf: () => ({ level: "full" }), chiefOf: () => false,
    run: async (node) => ({ ok: true, text: `${node.botId} did: ${node.text}` }),
  };
  coordinator = createCoordinator({ dataDir: dir, host: link.host(inner), log: () => {} });
  const options = { holdMs: 400, firstRetryMs: 20 };
  dialer = createDialer({ link, ...options });
  dialers = createDialers(link, dialer, new Map(), options);
  ticker = setInterval(() => coordinator.tick(), 15);

  const auth = (req: IncomingMessage): RequestAuth => {
    const bearer = /^Bearer (.+)$/u.exec(req.headers.authorization ?? "")?.[1];
    if (!bearer) return { kind: "loopback", scopes: ["admin", "client"] };
    const one = STANDING[bearer] ? { id: `${bearer}-session`, ...STANDING[bearer] } : issued.get(bearer);
    return { kind: "session", via: "bearer", scopes: ["admin", "client"], session: { id: one?.id ?? "unknown", email: "sam@example.com", ...one } as SessionRecord };
  };
  async function listen(fetchImpl?: typeof fetch, at = 0): Promise<string> {
    const routes = createBotLinkRoutes({
      link, dialer, dialers, commands: grants, environmentId: id, kind, seenMs: 900, power: () => null, single: () => single,
      local: (who) => who.kind === "loopback", owner: (who) => who.kind === "session" && who.scopes.includes("admin") && who.session.id !== "unknown",
      issue: (_auth, _label, computerId, invite) => {
        const token = `${invite ? "invite" : "link"}-${label}-${++minted}-0123456789`;
        issued.set(token, { id: `session-${minted}`, userId: invite ? inviteSessionUser(computerId) : linkSessionUser(computerId) });
        return { token, sessionId: `session-${minted}` };
      },
      revoke: (sessionId) => { revoked.push(sessionId); for (const [token, one] of issued) if (one.id === sessionId) issued.delete(token); },
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    http = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/.well-known/openmausbot/environment") return json(res, 200, { environmentId: answersAs ?? id });
      // What a real server's request layer does first: a link's or a one-time pairing's sign-in reaches its own routes only.
      const who = auth(req);
      if (who.kind === "session") { const narrowed = linkSessionRefusal(who.session, req.method ?? "GET", url.pathname); if (narrowed) return json(res, 403, { error: narrowed }); }
      const read = async (request: IncomingMessage, max: number) => {
        const body = await readBody(request, max);
        if (url.pathname === SYNC_PATH) for (const raw of (body as { frames?: unknown[] } | null)?.frames ?? []) { const frame = frameSchema.safeParse(raw); if (frame.success) taken.push(frame.data); }
        return body;
      };
      void routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: who, json: json as never, readBody: read as never })
        .catch((error) => { if (!res.headersSent) json(res, 500, { error: String(error) }); });
    });
    http.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((resolve) => http!.listen(at, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }
  return {
    label, dir, taken, requests, revoked, grants, get link() { return link; },
    self: { id, name: label },
    listen,
    shared(on: boolean) { single = !on; },
    answerAs(id: string | undefined) { answersAs = id; },
    /** The tokens of sign-ins this place issued and has not ended. */
    live: () => [...issued.keys()],
    async fetch(method: string, path: string, body?: unknown, bearer?: string) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    },
    /** It stops answering at its address (it is set up again, say). */
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => { if (http) http.close(() => resolve()); else resolve(); });
      http = undefined;
      // Kept-alive connections to it notice they were cut before anything asks there again.
      await new Promise((resolve) => setTimeout(resolve, 100));
    },
    async close() {
      if (ticker) clearInterval(ticker);
      dialers.close(); dialer.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => { if (http) http.close(() => resolve()); else resolve(); });
      link.close();
      try { coordinator.close(); } catch { /* closed */ }
      removeTempDir(dir);
    },
  };
}
type Place = ReturnType<typeof place>;

const places: Place[] = [];
afterEach(async () => { for (const one of places.splice(0)) await one.close(); });
const make = (label: string, kind: PlaceKind, id?: string) => { const made = place(label, kind, id); places.push(made); return made; };

/** What the owner's app asks My Cloud for, for `server`. */
const inviteFor = (server: Place) => ({ computer: server.self, name: "My Cloud", kind: "server", invite: true });

describe("a one-time pairing for a server", () => {
  it("is made only for the owner's own sign-in, only for a server, and is not the link itself", async () => {
    const cloud = make("cloud", "cloud"), server = make("server", "server");
    await cloud.listen();
    for (const who of [undefined, "script", "guest", "shareOwn", "moving"]) {
      const refused = await cloud.fetch("POST", PAIR_PATH, inviteFor(server), who);
      expect(refused.status, String(who)).toBe(403);
    }
    expect((await cloud.fetch("POST", PAIR_PATH, { ...inviteFor(server), kind: "computer" }, "owner")).status).toBe(403);
    const made = await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner");
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body).toEqual({ invite: expect.stringMatching(/^invite-/u), place: { id: "cloud-environment", name: "My Cloud" }, expiresInMs: INVITE_MS });
    expect(cloud.link.on()).toBe(false);
    // A pairing made with it cannot make another, nor reach anything but the pairing.
    expect((await cloud.fetch("POST", PAIR_PATH, inviteFor(server), made.body.invite)).status).toBe(403);
    expect(cloud.live()).toEqual([]);
    const other = (await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    for (const [method, path] of [["POST", SYNC_PATH], ["GET", STATE_PATH], ["DELETE", PAIR_PATH], ["GET", "/api/bots"]] as const) {
      expect((await cloud.fetch(method, path, method === "POST" ? { ack: 0, frames: [], wait: 0 } : undefined, other)).status, `${method} ${path}`).toBe(403);
    }
    // Only My Cloud makes them: a server or a computer refuses, for its owner too.
    const box = make("box", "server"), desk = make("desk", "computer");
    await box.listen(); await desk.listen();
    for (const one of [box, desk]) expect((await one.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).status).toBe(403);
    expect([box.live(), desk.live()]).toEqual([[], []]);
    expect(linkSessionRefusal({ userId: inviteSessionUser("x") }, "POST", PAIR_PATH)).toBeNull();
    expect(linkSessionRefusal({ userId: inviteSessionUser("x") }, "GET", "/api/auth/session")).toMatch(/only pairs one server/u);
  });

  it("pairs only the server it was made for, as a server, once", async () => {
    const cloud = make("cloud", "cloud"), server = make("server", "server");
    await cloud.listen();
    const invite = async () => (await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    const pairing = { computer: server.self, name: "My Cloud", kind: "server" };

    // Another place, or the same one as a computer: refused, and the pairing is spent.
    const first = await invite();
    expect((await cloud.fetch("POST", PAIR_PATH, { ...pairing, computer: { id: "elsewhere", name: "Elsewhere" } }, first)).status).toBe(403);
    expect((await cloud.fetch("POST", PAIR_PATH, pairing, first)).status).toBe(403);
    const second = await invite();
    expect((await cloud.fetch("POST", PAIR_PATH, { ...pairing, kind: "computer" }, second)).status).toBe(403);
    expect(cloud.link.on()).toBe(false);

    // Two at once with the same one: one pairs.
    const third = await invite();
    const both = await Promise.all([cloud.fetch("POST", PAIR_PATH, pairing, third), cloud.fetch("POST", PAIR_PATH, pairing, third)]);
    expect(both.map((one) => one.status).sort()).toEqual([200, 403]);
    const paired = both.find((one) => one.status === 200)!.body;
    expect(paired).toEqual({ token: expect.stringMatching(/^link-/u), place: { id: "cloud-environment", name: "My Cloud" } });
    // My Cloud records it as what it is: a server, whose work runs confined there unless the person lets it run commands.
    expect(cloud.link.kindOfLinked(peerKey(server.self.id))).toBe("server");
    expect(cloud.live()).toEqual([paired.token]);
    expect((await cloud.fetch("POST", PAIR_PATH, pairing, third)).status).toBe(403);
  });

  it("ends one never used when the owner's app unpairs that server", async () => {
    const cloud = make("cloud", "cloud"), server = make("server", "server"), other = make("other", "server");
    await cloud.listen();
    const unused = (await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    const kept = (await cloud.fetch("POST", PAIR_PATH, inviteFor(other), "owner")).body.invite as string;
    expect((await cloud.fetch("DELETE", `${PAIR_PATH}?computer=${server.self.id}`, undefined, "owner")).status).toBe(200);
    expect(cloud.live()).toEqual([kept]);
    expect((await cloud.fetch("POST", PAIR_PATH, { computer: server.self, name: "My Cloud", kind: "server" }, unused)).status).toBe(403);
    expect(cloud.link.on()).toBe(false);
  });
});

describe("a server links My Cloud when its owner's app asks", () => {
  /** A server, a Cloud, and a one-time pairing for that server made over the owner's sign-in at the Cloud. */
  async function ready(fetchImpl?: typeof fetch) {
    const cloud = make("cloud", "cloud"), server = make("server", "server");
    const cloudOrigin = await cloud.listen();
    await server.listen(fetchImpl);
    const invite = async () => (await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    const dial = async (who?: string, more: Record<string, unknown> = {}) => server.fetch("PUT", DIAL_PATH, { on: true, origin: cloudOrigin, invite: await invite(), name: "Box", cloud: { ...cloud.self, name: "My Cloud" }, ...more }, who);
    return { cloud, server, cloudOrigin, invite, dial };
  }

  it("refuses everyone but the owner's own sign-in, and a server someone else can sign in to", async () => {
    const { cloud, server, dial } = await ready();
    // Security: no program on the server (an SSH tunnel's caller is one), no script's token, no sign-in opened with a
    // share link, for a guest or as the owner's own, no sign-in for moving a bot in.
    for (const who of [undefined, "script", "guest", "shareOwn", "moving"]) {
      const refused = await dial(who);
      expect(refused.status, String(who)).toBe(403);
      expect((await server.fetch("GET", DIAL_PATH, undefined, who)).status, `GET ${String(who)}`).toBe(403);
    }
    // Nor a link's own sign-in, or a one-time pairing.
    const linked = await cloud.fetch("POST", PAIR_PATH, { computer: { id: "desk", name: "Desk" }, name: "My Cloud", kind: "computer" }, "owner");
    expect((await server.fetch("PUT", DIAL_PATH, { on: false }, linked.body.token)).status).toBe(403);
    // While someone else can sign in, not even the owner.
    server.shared(true);
    expect((await dial("owner")).status).toBe(403);
    server.shared(false);
    expect(server.link.on()).toBe(false);
    expect(cloud.link.kindOfLinked(peerKey(server.self.id))).toBeUndefined();
  });

  it("on a Cloud or a computer the route does nothing", async () => {
    const cloud = make("cloud", "cloud"), computer = make("computer", "computer");
    await cloud.listen(); await computer.listen();
    for (const one of [cloud, computer]) {
      expect((await one.fetch("PUT", DIAL_PATH, { on: false }, "owner")).status).toBe(403);
      expect((await one.fetch("GET", DIAL_PATH, undefined, "owner")).status).toBe(403);
      expect(one.link.on()).toBe(false);
    }
  });

  it("pairs as a server with the one-time pairing, keeps the link's sign-in to itself, and each side hears the other's bots", async () => {
    const { cloud, server, cloudOrigin, dial } = await ready();
    const on = await dial("owner");
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({ on: true, origin: cloudOrigin, place: { id: "cloud-environment", name: "My Cloud" } });
    expect(JSON.stringify(on.body)).not.toMatch(/link-cloud-|invite-/u);
    expect(cloud.link.kindOfLinked(peerKey(server.self.id))).toBe("server");
    expect(server.link.kindOfLinked(peerKey(cloud.self.id))).toBe("cloud");
    // Kept as a link its owner's app had it make, so what it sends is held to the owner's own work (owner-lineage.ts).
    expect(server.link.dials()).toEqual([expect.objectContaining({ cloud: true, dialed: true })]);
    expect(JSON.parse(readFileSync(join(server.dir, "bot-link.json"), "utf8"))).toMatchObject({ role: "dialer", dialed: true });
    // The pairing is spent; only the link's own sign-in lives at the Cloud.
    expect(cloud.live()).toEqual([expect.stringMatching(/^link-/u)]);
    await until(() => server.link.online(peerKey(cloud.self.id)) && server.link.linked().some((one) => one.bot.id === "cloud-bot"), "the server hears the Cloud");
    await until(() => cloud.link.linked().some((one) => one.bot.id === "server-bot"), "the Cloud hears the server");
    const read = await server.fetch("GET", DIAL_PATH, undefined, "owner");
    expect(read.body).toMatchObject({ on: true, origin: cloudOrigin, online: true, asleep: false, needsPairing: false });
    expect(JSON.stringify(read.body)).not.toMatch(/link-cloud-/u);

    // Off: the server ends it and tells the Cloud, which ends that link's sign-in.
    const off = await server.fetch("PUT", DIAL_PATH, { on: false }, "owner");
    expect(off.body).toEqual({ on: false });
    await until(() => !cloud.link.has(peerKey(server.self.id)), "the Cloud ends its side");
    expect(cloud.live()).toEqual([]);
  });

  it("links nothing when another place answers at the Cloud's address, and ends what that place gave", async () => {
    const { cloud, server, cloudOrigin, invite } = await ready();
    const refused = await server.fetch("PUT", DIAL_PATH, { on: true, origin: cloudOrigin, invite: await invite(), name: "Box", cloud: { id: "another-cloud", name: "My Cloud" } }, "owner");
    expect([refused.status, refused.body.error]).toEqual([502, expect.stringContaining("Another place")]);
    expect(server.link.on()).toBe(false);
    await until(() => !cloud.link.has(peerKey(server.self.id)), "the Cloud forgets it");
    expect(cloud.live()).toEqual([]);
    // Only a Cloud's own kind of address: https, and plain http to this machine only under a test's switch.
    expect((await server.fetch("PUT", DIAL_PATH, { on: true, origin: "http://203.0.113.4", invite: await invite(), name: "Box", cloud: cloud.self }, "owner")).status).toBe(400);
    delete process.env.OMB_TEST_LOOPBACK_CLOUD;
    try {
      const plain = await server.fetch("PUT", DIAL_PATH, { on: true, origin: cloudOrigin, invite: await invite(), name: "Box", cloud: cloud.self }, "owner");
      expect([plain.status, plain.body.error]).toEqual([400, expect.stringContaining("https")]);
    } finally { process.env.OMB_TEST_LOOPBACK_CLOUD = "1"; }
    expect(server.link.on()).toBe(false);
  });

  it("keeps one link to My Cloud: one set up again at the same address replaces it, and off ends every one", async () => {
    const { cloud, server, cloudOrigin, dial } = await ready();
    expect((await dial("owner")).status).toBe(200);
    // My Cloud set up again at the same address: another identity answers there now.
    await cloud.stop();
    const again = make("cloud", "cloud", "cloud-set-up-again");
    await again.listen(undefined, Number(new URL(cloudOrigin).port));
    const invite = (await again.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    const on = await server.fetch("PUT", DIAL_PATH, { on: true, origin: cloudOrigin, invite, name: "Box", cloud: { ...again.self, name: "My Cloud" } }, "owner");
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({ on: true, place: { id: "cloud-set-up-again" } });
    expect(server.link.dials().filter((one) => one.cloud).map((one) => one.peer)).toEqual([peerKey("cloud-set-up-again")]);
    await until(() => server.link.online(peerKey("cloud-set-up-again")), "linked again");
    expect((await server.fetch("GET", DIAL_PATH, undefined, "owner")).body).toMatchObject({ on: true, needsPairing: false });
    expect((await server.fetch("PUT", DIAL_PATH, { on: false }, "owner")).body).toEqual({ on: false });
    expect(server.link.dials()).toEqual([]);
  });

  it("takes the app's word on the Cloud's sleep, as how long ago it heard it, for its Cloud's address only", async () => {
    const { server, cloudOrigin, dial } = await ready();
    expect((await dial("owner")).status).toBe(200);
    await until(() => server.link.online(cloudKey(server)), "linked");
    expect((await server.fetch("PUT", DIAL_PATH, { cloud: "asleep", origin: "https://other.example", heardMsAgo: 0 }, "owner")).body.asleep).toBe(false);
    const asleep = await server.fetch("PUT", DIAL_PATH, { cloud: "asleep", origin: cloudOrigin, heardMsAgo: 0 }, "owner");
    expect(asleep.body).toMatchObject({ asleep: true, parkedMsAgo: expect.any(Number) });
    // An "awake" heard before it parked starts nothing; one heard since does.
    expect((await server.fetch("PUT", DIAL_PATH, { cloud: "awake", origin: cloudOrigin, heardMsAgo: 60_000 }, "owner")).body.asleep).toBe(true);
    expect((await server.fetch("PUT", DIAL_PATH, { cloud: "awake", origin: cloudOrigin, heardMsAgo: 0 }, "owner")).body.asleep).toBe(false);
  });
});

const cloudKey = (server: Place) => server.link.dials().find((one) => one.cloud)?.peer ?? "";

describe("the owner lets another place run commands on a server or a Cloud", () => {
  /** A server linked to My Cloud by its own link, as the owner's app has it, and each one's key at the other. */
  async function linked() {
    const cloud = make("cloud", "cloud"), server = make("server", "server");
    const cloudOrigin = await cloud.listen();
    await server.listen();
    const invite = (await cloud.fetch("POST", PAIR_PATH, inviteFor(server), "owner")).body.invite as string;
    const on = await server.fetch("PUT", DIAL_PATH, { on: true, origin: cloudOrigin, invite, name: "Box", cloud: { ...cloud.self, name: "My Cloud" } }, "owner");
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    return { cloud, server, cloudKey: peerKey(cloud.self.id), serverKey: peerKey(server.self.id) };
  }

  it("lists each linked server or Cloud, off until the owner turns it on, and keeps what they chose", async () => {
    const { cloud, server, cloudKey, serverKey } = await linked();
    expect((await server.fetch("GET", COMMANDS_PATH, undefined, "owner")).body).toEqual({ places: [{ key: cloudKey, kind: "cloud", id: cloud.self.id, name: "My Cloud", on: false }] });
    expect((await cloud.fetch("GET", COMMANDS_PATH, undefined, "owner")).body).toEqual({ places: [{ key: serverKey, kind: "server", id: server.self.id, name: "Box", on: false }] });

    const on = await server.fetch("PUT", COMMANDS_PATH, { peer: cloudKey, on: true }, "owner");
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.places[0].on).toBe(true);
    expect(server.grants.granted(cloudKey)).toBe(true);
    expect(JSON.parse(readFileSync(join(server.dir, "bot-link-commands.json"), "utf8")).places).toHaveProperty(cloudKey);
    // A place's key may come with the `s` a place's key starts with in the app.
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: `s${serverKey}`, on: true }, "owner")).body.places[0].on).toBe(true);
    expect(cloud.grants.granted(serverKey)).toBe(true);
    // Each place's grant is its own: turning one off leaves the other.
    expect((await server.fetch("PUT", COMMANDS_PATH, { peer: cloudKey, on: false }, "owner")).body.places[0].on).toBe(false);
    expect([server.grants.granted(cloudKey), cloud.grants.granted(serverKey)]).toEqual([false, true]);
  });

  it("refuses everyone but the owner's own sign-in, and a place someone else can sign in to", async () => {
    const { cloud, server, cloudKey, serverKey } = await linked();
    // Security: no program on the place (an SSH tunnel's caller is one, and loopback without a sign-in), no script's or
    // Bot API key's token, no sign-in opened with a share link (a guest's or the owner's own), none for moving a bot in,
    // and none of a fixed term.
    for (const [one, key] of [[server, cloudKey], [cloud, serverKey]] as const) {
      for (const who of [undefined, "script", "guest", "shareOwn", "moving", "fixed"]) {
        expect((await one.fetch("PUT", COMMANDS_PATH, { peer: key, on: true }, who)).status, `${one.label} PUT ${String(who)}`).toBe(403);
        expect((await one.fetch("GET", COMMANDS_PATH, undefined, who)).status, `${one.label} GET ${String(who)}`).toBe(403);
      }
    }
    // Nor a link's own sign-in, or a one-time pairing.
    const computer = await cloud.fetch("POST", PAIR_PATH, { computer: { id: "desk", name: "Desk" }, name: "My Cloud", kind: "computer" }, "owner");
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: serverKey, on: true }, computer.body.token)).status).toBe(403);
    const invite = (await cloud.fetch("POST", PAIR_PATH, inviteFor(make("other", "server")), "owner")).body.invite as string;
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: serverKey, on: true }, invite)).status).toBe(403);
    expect([server.grants.list(), cloud.grants.list()]).toEqual([[], []]);
    // While someone else can sign in, not even the owner.
    for (const [one, key] of [[server, cloudKey], [cloud, serverKey]] as const) {
      one.shared(true);
      expect((await one.fetch("PUT", COMMANDS_PATH, { peer: key, on: true }, "owner")).status, one.label).toBe(403);
      expect((await one.fetch("GET", COMMANDS_PATH, undefined, "owner")).status, one.label).toBe(403);
    }
    expect([server.grants.list(), cloud.grants.list()]).toEqual([[], []]);
  });

  it("names only a server or a Cloud linked here now, and does nothing on a computer", async () => {
    const { cloud, serverKey } = await linked();
    // A computer's work runs at the bot's own level on a server or a Cloud: it is never listed, and has no grant to set.
    const desk = await cloud.fetch("POST", PAIR_PATH, { computer: { id: "desk", name: "Desk" }, name: "My Cloud", kind: "computer" }, "owner");
    expect(desk.status).toBe(200);
    expect((await cloud.fetch("GET", COMMANDS_PATH, undefined, "owner")).body.places.map((one: { key: string }) => one.key)).toEqual([serverKey]);
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: peerKey("desk"), on: true }, "owner")).status).toBe(404);
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: "0badc0de", on: true }, "owner")).status).toBe(404);
    expect((await cloud.fetch("PUT", COMMANDS_PATH, { peer: serverKey, on: "yes" }, "owner")).status).toBe(400);
    expect((await cloud.fetch("DELETE", COMMANDS_PATH, undefined, "owner")).status).toBe(405);
    expect(cloud.grants.list()).toEqual([]);
    const computer = make("computer", "computer");
    await computer.listen();
    expect((await computer.fetch("GET", COMMANDS_PATH, undefined, "owner")).status).toBe(403);
    expect((await computer.fetch("PUT", COMMANDS_PATH, { peer: serverKey, on: true }, "owner")).status).toBe(403);
  });
});
