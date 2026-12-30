import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { EXTENSION_LINK_PATH, EXTENSION_LINK_TICKET_PATH, LINK_CLOSE, LINK_LIMITS, LINK_PROTOCOL } from "../../shared/browser-link.ts";
import { extensionOrigins, MIN_EXTENSION_VERSION } from "../../shared/mausbot-protocol.ts";
import { ExtensionLinks } from "../browser/extension/links.ts";
import { json, readBody } from "../harness/http.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { createExtensionLinkRoutes } from "./extension-link.ts";
import { PASS } from "./pass.ts";
import { createUpgrades } from "./upgrades.ts";

// Main's own choice of the IDs it hands this server (electron/extension-grants.mjs has no typings).
const GRANTS_MODULE: string = "../../electron/extension-grants.mjs";
const { extensionIds, MAUSBOT_DEVELOPMENT_ID, MAUSBOT_PRODUCTION_ID } = await import(GRANTS_MODULE) as { extensionIds(env: Record<string, string>, packaged: boolean): string; MAUSBOT_DEVELOPMENT_ID: string; MAUSBOT_PRODUCTION_ID: string };
const OTHER_EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const PRODUCTION = `chrome-extension://${MAUSBOT_PRODUCTION_ID}`;
const DEVELOPMENT = `chrome-extension://${MAUSBOT_DEVELOPMENT_ID}`;
const INSTALLATION = "mbx_AAAAAAAAAAAAAAAAAAAAAA";
const OTHER_INSTALLATION = "mbx_BBBBBBBBBBBBBBBBBBBBBB";
const GRANT = "tg_AAAAAAAAAAAAAAAA";
/** This place's own pages, where the person is signed in. */
const OWN = "https://maus.example.test/";

let dir: string;
let sessions: SessionRegistry;
let links: ExtensionLinks;
let server: Server;
let base: string;
let allows: boolean;
let mayLink: boolean;
/** The link still holds here (the lending rule, shared computers), as the sweep asks. */
let holds: boolean;
let origins: ReadonlySet<string>;
/** How far this place's clock is ahead. */
let later: number;
const sockets: WebSocket[] = [];
const downloads: Array<{ botId: string | null; threadId: string | null; url: string }> = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-extension-link-"));
  sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  allows = true;
  mayLink = true;
  holds = true;
  origins = extensionOrigins(extensionIds({}, true));
  later = 0;
  downloads.length = 0;
  links = new ExtensionLinks({ placeVersion: "9.9.9", environmentId: "env_fixture", local: true, live: (id) => sessions.isLive(id), mayStay: () => holds, helloMs: 300, onDownload: (event) => downloads.push(event),
    ownPages: { kept: () => true, has: (url) => url.startsWith(OWN) }, now: () => Date.now() + later, settleMs: 1_500 });
  const upgrades = createUpgrades();
  const routes = createExtensionLinkRoutes({
    placeAllows: () => allows, extensionOrigins: () => origins, mayLink: () => mayLink, person: (session) => `person:${session.id}`, sessions,
    accept: (upgrade, identity) => links.accept(upgrade, identity), upgrades,
  });
  sessions.onSessionRevoked((id, reason) => links.sessionEnded(id, reason));
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fixture.invalid");
    if (await routes.before(req, res, url.pathname)) return;
    const gate = resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", linkPath: EXTENSION_LINK_PATH, url, features: { sharedComputers: true } });
    if (!gate.auth) return void json(res, gate.status, { error: gate.error, ...(gate.code ? { code: gate.code } : {}) });
    const answered = await routes.routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: gate.auth, json, readBody });
    if (answered === PASS && !res.headersSent) json(res, 404, { error: "not found" });
  };
  server = createServer((req, res) => void handle(req, res));
  upgrades.attach(server, handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  links.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sessions.close();
  rmSync(dir, { recursive: true, force: true });
});

function mausbot(installation = INSTALLATION) {
  return sessions.issue({ label: "MausBot (Chrome)", scopes: ["client"], installation });
}

async function ticketFor(token: string, body: unknown = { installation: INSTALLATION }, contentType = "application/json") {
  const response = await fetch(`http://${base}${EXTENSION_LINK_TICKET_PATH}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": contentType }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as { ticket?: string; expiresAt?: number; code?: string } };
}

type Frame = { t: string; [key: string]: unknown };
interface Opened { ws: WebSocket; frames: Frame[]; closed: Promise<number> }

function connect(ticket: string | null, origin: string | null = PRODUCTION): Promise<Opened | { status: number; code?: string }> {
  return new Promise((resolve) => {
    const query = ticket === null ? "" : `?ticket=${encodeURIComponent(ticket)}`;
    const ws = new WebSocket(`ws://${base}${EXTENSION_LINK_PATH}${query}`, { headers: origin ? { origin } : {} });
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Frame));
    const closed = new Promise<number>((done) => ws.on("close", (code) => done(code)));
    ws.on("open", () => resolve({ ws, frames, closed }));
    ws.on("unexpected-response", (_req, res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, code: (JSON.parse(text || "{}") as { code?: string }).code }));
    });
    ws.on("error", () => undefined);
  });
}

function opened(result: Opened | { status: number }): Opened {
  if (!("ws" in result)) throw new Error(`expected an open link, got ${result.status}`);
  return result;
}

const hello = (extra: Record<string, unknown> = {}) => JSON.stringify({
  v: 1, t: "hello", protocol: LINK_PROTOCOL, extensionVersion: MIN_EXTENSION_VERSION, chromeVersion: "141.0.0.0", installation: INSTALLATION, capabilities: ["fillLogin"], ...extra,
});

async function frameOf(link: Opened, t: string): Promise<Frame> {
  for (let tries = 0; tries < 200; tries++) {
    const found = link.frames.find((one) => one.t === t);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${t} frame; got ${JSON.stringify(link.frames)}`);
}

async function welcomed(token: string, extra: Record<string, unknown> = {}): Promise<Opened> {
  const { body } = await ticketFor(token);
  const link = opened(await connect(body.ticket!));
  link.ws.send(hello(extra));
  await frameOf(link, "welcome");
  return link;
}

describe("the link ticket", () => {
  it("goes to MausBot's own bearer session for its own installation, for 60 seconds", async () => {
    const { token } = mausbot();
    const issued = await ticketFor(token);
    expect(issued.status).toBe(201);
    expect(issued.body.ticket).toMatch(/^omb_link_/);
    expect(issued.body.expiresAt! - Date.now()).toBeLessThanOrEqual(LINK_LIMITS.ticketMs);
    expect((await ticketFor(token, { installation: OTHER_INSTALLATION })).body.code).toBe("browser_link_wrong_installation");
    expect((await ticketFor(token, { installation: "nope" })).status).toBe(400);
    expect((await ticketFor(token, { installation: INSTALLATION }, "text/plain")).status).toBe(415);
  });

  it("refuses a session that isn't a bearer session", async () => {
    const response = await fetch(`http://${base}${EXTENSION_LINK_TICKET_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installation: INSTALLATION }) });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe("browser_link_bearer");
  });

  it("opens one link and never a second time", async () => {
    const { token } = mausbot();
    const { body } = await ticketFor(token);
    opened(await connect(body.ticket!));
    expect(await connect(body.ticket!)).toEqual({ status: 401, code: "browser_link_ticket" });
  });

  it("keeps at most two open per session", async () => {
    const { token } = mausbot();
    const first = (await ticketFor(token)).body.ticket!;
    await ticketFor(token);
    await ticketFor(token);
    expect(await connect(first)).toEqual({ status: 401, code: "browser_link_ticket" });
  });

  it("is no stream ticket, and a stream ticket opens no link", async () => {
    const { token, session } = mausbot();
    const stream = sessions.issueStreamTicket(session.id).ticket;
    expect(await connect(stream)).toEqual({ status: 401, code: "browser_link_ticket" });
    const link = (await ticketFor(token)).body.ticket!;
    const events = await fetch(`http://${base}/api/events?ticket=${encodeURIComponent(link)}`);
    expect(events.status).toBe(401);
    // Trying it on the wrong path didn't spend it.
    opened(await connect(link));
  });

  it("reports the session's end with its contract code once the session ended", async () => {
    const { token, session } = mausbot();
    const { body } = await ticketFor(token);
    sessions.revoke(session.id);
    expect(await connect(body.ticket!)).toEqual({ status: 401, code: "session_revoked" });
  });

  it("refuses a ticket bound to another copy of MausBot", async () => {
    const { session } = mausbot();
    const { ticket } = sessions.issueTicket(session.id, "extension-link", { installation: OTHER_INSTALLATION });
    expect(await connect(ticket)).toEqual({ status: 401, code: "browser_link_wrong_installation" });
  });
});

describe("where a link may open", () => {
  it("a team Cloud or a hosted workspace refuses the ticket and the socket", async () => {
    const { token, session } = mausbot();
    const { ticket } = sessions.issueTicket(session.id, "extension-link", { installation: INSTALLATION });
    allows = false;
    expect(await ticketFor(token)).toMatchObject({ status: 404, body: { code: "browser_link_not_here" } });
    expect(await connect(ticket)).toEqual({ status: 404, code: "browser_link_not_here" });
  });

  it("a session whose person may not lend here gets no ticket and no link", async () => {
    const { token, session } = mausbot();
    const { ticket } = sessions.issueTicket(session.id, "extension-link", { installation: INSTALLATION });
    mayLink = false;
    expect(await ticketFor(token)).toMatchObject({ status: 404, body: { code: "browser_link_not_here" } });
    expect(await connect(ticket)).toEqual({ status: 404, code: "browser_link_not_here" });
  });

  it("only MausBot's origin opens it: production always, the development build only in a development app", async () => {
    const { token } = mausbot();
    const tickets = async () => (await ticketFor(token)).body.ticket!;
    expect(await connect(await tickets(), null)).toEqual({ status: 403, code: "browser_link_origin" });
    expect(await connect(await tickets(), "https://attacker.invalid")).toEqual({ status: 403, code: "browser_link_origin" });
    expect(await connect(await tickets(), DEVELOPMENT)).toEqual({ status: 403, code: "browser_link_origin" });
    opened(await connect(await tickets(), PRODUCTION)).ws.close();

    origins = extensionOrigins(extensionIds({}, false));
    opened(await connect(await tickets(), DEVELOPMENT)).ws.close();
    origins = extensionOrigins(extensionIds({}, true));
    expect(await connect(await tickets(), OTHER_EXTENSION)).toEqual({ status: 403, code: "browser_link_origin" });
    expect(origins.has(DEVELOPMENT)).toBe(false);
    expect(await connect(await tickets(), DEVELOPMENT)).toEqual({ status: 403, code: "browser_link_origin" });
  });

  it("an upgrade without a ticket is refused", async () => {
    const refused = await connect(null);
    expect("ws" in refused).toBe(false);
    expect([401, 403]).toContain((refused as { status: number }).status);
  });
});

describe("the link", () => {
  it("welcomes a current MausBot with this place's terms and answers its pings", async () => {
    const { token } = mausbot();
    const link = await welcomed(token, { computerId: "cmp_1" });
    expect(await frameOf(link, "welcome")).toMatchObject({ protocol: 1, placeVersion: "9.9.9", environmentId: "env_fixture", minExtensionVersion: MIN_EXTENSION_VERSION, local: true });
    expect(links.links()).toEqual([expect.objectContaining({ installation: INSTALLATION, computerId: "cmp_1", extensionVersion: MIN_EXTENSION_VERSION })]);
    link.ws.send(JSON.stringify({ v: 1, t: "ping", at: 42 }));
    expect(await frameOf(link, "pong")).toMatchObject({ at: 42 });
  });

  it("closes 4408 when no hello comes", async () => {
    const { token } = mausbot();
    const link = opened(await connect((await ticketFor(token)).body.ticket!));
    expect(await link.closed).toBe(LINK_CLOSE.helloTimeout);
  });

  it("asks an old MausBot to update, and says when the place is the one behind", async () => {
    const { token } = mausbot();
    const old = opened(await connect((await ticketFor(token)).body.ticket!));
    old.ws.send(hello({ extensionVersion: "0.1.1" }));
    expect(await frameOf(old, "update-required")).toMatchObject({ who: "extension", minVersion: MIN_EXTENSION_VERSION });
    expect(await old.closed).toBe(LINK_CLOSE.updateRequired);

    const ahead = opened(await connect((await ticketFor(token)).body.ticket!));
    ahead.ws.send(hello({ protocol: { min: LINK_PROTOCOL.max + 1, max: LINK_PROTOCOL.max + 2 } }));
    expect(await frameOf(ahead, "update-required")).toMatchObject({ who: "place", minVersion: "9.9.9" });
    expect(await ahead.closed).toBe(LINK_CLOSE.updateRequired);
  });

  it("closes on a bad frame, a frame before hello and another installation's hello", async () => {
    const { token } = mausbot();
    const bad = opened(await connect((await ticketFor(token)).body.ticket!));
    bad.ws.send("{not json");
    expect(await bad.closed).toBe(LINK_CLOSE.badFrame);
    const early = opened(await connect((await ticketFor(token)).body.ticket!));
    early.ws.send(JSON.stringify({ v: 1, t: "ping", at: 1 }));
    expect(await early.closed).toBe(LINK_CLOSE.badFrame);
    const other = opened(await connect((await ticketFor(token)).body.ticket!));
    other.ws.send(hello({ installation: OTHER_INSTALLATION }));
    expect(await other.closed).toBe(LINK_CLOSE.unauthenticated);
  });

  it("a second link from the same session replaces the first", async () => {
    const { token } = mausbot();
    const first = await welcomed(token);
    await welcomed(token);
    expect(await first.closed).toBe(LINK_CLOSE.replaced);
    expect(links.links()).toHaveLength(1);
  });

  it("hears session-ended and closes 4410 when its session is revoked", async () => {
    const { token, session } = mausbot();
    const link = await welcomed(token);
    sessions.revoke(session.id);
    expect(await frameOf(link, "session-ended")).toMatchObject({ code: "session_revoked" });
    expect(await link.closed).toBe(LINK_CLOSE.sessionEnded);
    expect(links.links()).toEqual([]);
  });

  it("hears installation_removed when its copy of MausBot is removed from Devices", async () => {
    const { token } = mausbot();
    const link = await welcomed(token);
    sessions.revokeInstallation(INSTALLATION);
    expect(await frameOf(link, "session-ended")).toMatchObject({ code: "installation_removed" });
    expect(await link.closed).toBe(LINK_CLOSE.sessionEnded);
  });
});

describe("tabs and ops over the link", () => {
  const event = (body: Record<string, unknown>) => JSON.stringify({ v: 1, t: "event", ...body });

  it("an op reaches MausBot with its budget, and its result comes back to the caller", async () => {
    const { token, session } = mausbot();
    const link = await welcomed(token);
    const live = links.link(session.id)!;
    const pending = live.ops.request({ op: "status", args: {}, tab: { grant: GRANT }, botId: "b1", threadId: "t1", remainingMs: 12_000 });
    const op = await frameOf(link, "op");
    expect(op).toMatchObject({ op: "status", tab: { grant: GRANT }, botId: "b1", threadId: "t1", budgetMs: 12_000 - LINK_LIMITS.linkAllowanceMs });
    link.ws.send(JSON.stringify({ v: 1, t: "result", opId: op.opId, ok: false, refusal: "chrome-page", message: "chrome://settings", elapsedMs: 2 }));
    expect(await pending).toEqual({ ok: false, refusal: "chrome-page", message: "chrome://settings" });
  });

  it("keeps each tab's grant, the person's hold on it, and stops the conversation that used the tab when its page downloads", async () => {
    const { token, session } = mausbot();
    const link = await welcomed(token);
    const live = links.link(session.id)!;
    const OTHER_GRANT = "tg_BBBBBBBBBBBBBBBB";
    link.ws.send(event({ event: "tab.granted", grant: GRANT, botId: "b1", via: "handover", url: "https://example.com/", title: "Example" }));
    link.ws.send(event({ event: "tab.granted", grant: OTHER_GRANT, botId: "b1", via: "open", url: "https://example.org/", title: "Other" }));
    await expect.poll(() => live.grants().length).toBe(2);
    live.noteThread(GRANT, "t1");
    live.noteThread(OTHER_GRANT, "t2");
    link.ws.send(event({ event: "tab.held", grant: GRANT }));
    await expect.poll(() => live.personControl.held(GRANT)).toBe(true);
    link.ws.send(event({ event: "tab.handed-back", grant: GRANT }));
    await expect.poll(() => live.personControl.held(GRANT)).toBe(false);
    link.ws.send(event({ event: "tab.download", grant: GRANT, url: "https://example.com/file.zip" }));
    await expect.poll(() => downloads, { message: "the tab's own conversation, not the bot's latest" }).toEqual([expect.objectContaining({ botId: "b1", threadId: "t1", url: "https://example.com/file.zip" })]);
    link.ws.close();
    await link.closed;
    const again = await welcomed(token);
    again.ws.send(event({ event: "tab.download", grant: OTHER_GRANT, url: "https://example.org/a.csv" }));
    await expect.poll(() => downloads.at(-1), { message: "and still after MausBot reconnects" }).toEqual(expect.objectContaining({ threadId: "t2" }));
    again.ws.send(event({ event: "tab.ended", grant: GRANT, reason: "debugger-cancelled" }));
    await expect.poll(() => links.link(session.id)?.grants()).toEqual([]);
  });

  it("drops an open link once its person may no longer link here (shared computers off, or the lending rule)", async () => {
    const { token } = mausbot();
    const link = await welcomed(token);
    holds = false;
    links.sweep();
    expect(await link.closed, "not as a dead session: MausBot keeps its sign-in").toBe(LINK_CLOSE.notHere);
  });

  it("answers a waiting op as lost when the link closes", async () => {
    const { token, session } = mausbot();
    const link = await welcomed(token);
    const pending = links.link(session.id)!.ops.request({ op: "status", args: {}, tab: { grant: GRANT }, botId: "b1", threadId: "t1", remainingMs: 30_000 });
    await frameOf(link, "op");
    link.ws.close();
    expect(await pending).toEqual({ ok: false, lost: "closed" });
  });
});

// A bot's own page goes on to this server's a second after the bot asked for a click there: the check before the step still
// saw the bot's page. So a change that arrives here asks where the bots' tabs are, and were.
describe("a change to this place while a bot uses someone's Chrome", () => {
  const event = (body: Record<string, unknown>) => JSON.stringify({ v: 1, t: "event", grant: GRANT, title: "", ...body });
  const BOT_PAGE = "https://bot.example/offer";
  const PRESS = { op: "click", args: { target: { selector: "[data-customer-confirm]" }, timeoutMs: 30_000, followMs: 5_000 }, tab: { grant: GRANT }, botId: "b1", threadId: "t1", remainingMs: 32_000 } as const;

  /** A bot with one tab in someone's Chrome, on its own page. */
  async function bot() {
    const { token, session } = mausbot();
    const link = await welcomed(token);
    const say = (body: Record<string, unknown>) => link.ws.send(event(body));
    say({ event: "tab.granted", botId: "b1", via: "open", url: BOT_PAGE });
    await expect.poll(() => links.link(session.id)!.grant(GRANT)?.url).toBe(BOT_PAGE);
    const steps = () => link.frames.filter((frame) => frame.t === "op");
    const sent = async (count: number) => { await expect.poll(() => steps().length).toBe(count); return steps()[count - 1]!; };
    return {
      link, token, say, steps, sent, live: () => links.link(session.id)!,
      press: (more: object = {}) => links.link(session.id)!.ops.request({ ...PRESS, ...more }),
      goes: async (url: string) => { say({ event: "tab.navigated", url }); await expect.poll(() => links.link(session.id)!.grant(GRANT)?.url).toBe(url); },
      answer: (step: Frame, body: Record<string, unknown>) => link.ws.send(JSON.stringify({ v: 1, t: "result", opId: step.opId, elapsedMs: 1, ...body })),
    };
  }
  const landed = (url: string) => ({ ok: true, value: { x: 1, y: 1, dialog: false, navigated: { url, title: "" } }, tab: { grant: GRANT, url, title: "" } });

  it("is refused when the press took it here, whether it arrives before the step's answer or after", async () => {
    const b = await bot();
    const press = b.press();
    const step = await b.sent(1);
    // The page has gone on by now. Its Chrome says so only with the step's answer, and the change is here first.
    const during = links.botAtOwnPage();
    b.answer(step, landed(OWN + "?settings=customers"));
    expect(await during).toBe(true);
    expect(await links.botAtOwnPage()).toBe(true);
    expect(await press, "and the bot is told nothing of the page").toEqual({ ok: false, refusal: "consent-page", message: "" });
    expect(await b.press(), "nor sends another step there").toMatchObject({ refusal: "consent-page" });
    expect(b.steps()).toHaveLength(1);

    await b.goes(BOT_PAGE);
    later += 9_000;
    expect(await links.botAtOwnPage(), "it left, but only now").toBe(true);
    later += 2_000;
    expect(await links.botAtOwnPage()).toBe(false);
  });

  it("is refused when the tab only passed through here during the step", async () => {
    const b = await bot();
    void b.press();
    const step = await b.sent(1);
    b.say({ event: "tab.navigated", url: OWN });
    b.answer(step, landed(BOT_PAGE));
    await expect.poll(() => links.botAtOwnPage()).toBe(true);
    expect(b.live().grant(GRANT)?.url).toBe(BOT_PAGE);
  });

  it("is refused after a cancelled step, which may have pressed before it heard", async () => {
    const b = await bot();
    const stop = new AbortController();
    const press = b.press({ signal: stop.signal });
    await b.sent(1);
    const during = links.botAtOwnPage();
    stop.abort();
    expect(await press).toEqual({ ok: false, lost: "cancelled" });
    expect(await during).toBe(true);
    later += 11_000;
    expect(await links.botAtOwnPage()).toBe(false);
  });

  it("is refused after a link closed in the middle, for as long as the step may still run there", async () => {
    const b = await bot();
    const press = b.press();
    await b.sent(1);
    const during = links.botAtOwnPage();
    b.link.ws.close();
    expect(await press).toEqual({ ok: false, lost: "closed" });
    expect(await during).toBe(true);
    later += 30_000;
    expect(await links.botAtOwnPage(), "no cancel reached it").toBe(true);
    later += 11_000;
    expect(await links.botAtOwnPage()).toBe(false);
  });

  it("is refused in every Chrome's name while one bot's tab stands here, until the person has it back", async () => {
    const b = await bot();
    await welcomed(mausbot().token);
    await b.goes(OWN);
    later += 60_000;
    expect(await links.botAtOwnPage()).toBe(true);
    b.say({ event: "tab.held" });
    await expect.poll(() => b.live().personControl.held(GRANT)).toBe(true);
    expect(await links.botAtOwnPage()).toBe(true);
    later += 11_000;
    expect(await links.botAtOwnPage(), "the person's own press").toBe(false);
    b.say({ event: "tab.handed-back" });
    await expect.poll(() => links.botAtOwnPage()).toBe(true);
    b.say({ event: "tab.ended", reason: "closed" });
    await expect.poll(() => b.live().grants()).toEqual([]);
    expect(await links.botAtOwnPage()).toBe(true);
    later += 11_000;
    expect(await links.botAtOwnPage()).toBe(false);
  });

  it("goes through while a bot works on another site all the time, also when its steps fail there", async () => {
    const b = await bot();
    expect(await links.botAtOwnPage(), "its tab stands elsewhere").toBe(false);
    const failed = b.press();
    const first = await b.sent(1);
    const during = links.botAtOwnPage();
    b.answer(first, { ok: false, driverError: "no such element" });
    const asked = await b.sent(2);
    expect(asked, "a failure doesn't say where the tab is").toMatchObject({ op: "status", tab: { grant: GRANT } });
    b.answer(asked, { ok: true, value: { url: BOT_PAGE, title: "" }, tab: { grant: GRANT, url: BOT_PAGE, title: "" } });
    expect(await during).toBe(false);
    expect(await failed).toMatchObject({ driverError: "no such element" });

    void b.press({ op: "fillLogin", args: {}, remainingMs: 110_000 });
    const long = await b.sent(3);
    expect(await links.botAtOwnPage(), "a sign-in there may take two minutes").toBe(false);
    b.answer(long, landed(BOT_PAGE));
    expect(await links.botAtOwnPage()).toBe(false);
  });

  it("is refused while a step still runs after the wait, which may have pressed here long before its answer", async () => {
    const b = await bot();
    // The page goes on to this server's after the first keys. The next ones reach a button here, and hundreds follow.
    void b.press({ op: "type", args: { text: "\t\t " + "x".repeat(490), followMs: 4_000 } });
    const typing = await b.sent(1);
    expect(await links.botAtOwnPage()).toBe(true);
    b.answer(typing, landed(BOT_PAGE));
    // Only until it ends, and it ended elsewhere.
    await expect.poll(() => links.botAtOwnPage()).toBe(false);
  });

  it("is refused when a step failed and the tab is here, or doesn't say", async () => {
    const b = await bot();
    void b.press();
    b.answer(await b.sent(1), { ok: false, driverError: "the page went away" });
    const here = links.botAtOwnPage();
    b.answer(await b.sent(2), { ok: true, value: { url: OWN, title: "" } });
    expect(await here).toBe(true);

    const c = await bot();
    void c.press();
    c.answer(await c.sent(1), { ok: false, refusal: "tab-gone", message: "" });
    later += 11_000;
    const silent = links.botAtOwnPage();
    c.answer(await c.sent(2), { ok: false, refusal: "tab-gone", message: "" });
    expect(await silent).toBe(true);
  });
});
