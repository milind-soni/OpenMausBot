// The routes of the link between a person's computers and their Cloud (server/bot-link/link.ts).
//
// On a computer, /api/bot-link is the one switch, for the app on that computer alone: on (with the Cloud's address, the
// account, and the sign-in the Cloud gave this link), off, and the app's word on whether a Cloud that sleeps is awake.
// On the Cloud, /api/bot-link/pair is asked once by the app over the person's own sign-in there and answers with a
// sign-in for that computer's link alone; /api/bot-link/sync is the standing exchange, taken only from that sign-in.
//
// Security: pairing needs the owner's session on a place that is one person's own (never a team's or a shared server),
// and that is asked again on every pairing and exchange: once someone else can sign in, every link that asks this place
// ends (`single`). A link to an own server or computer asks only an address that keeps its sign-in private (protocol.ts
// `linkOriginAllowed`). A link through an SSH tunnel asks only while the app says that tunnel is up. A link to a server or
// a computer ends without a word to its address: the app tells that place itself, over the person's own sign-in, once it
// read who answers there.
// The sign-in it issues is good for the link's own routes and nothing else (`linkSessionRefusal`), so the file that keeps
// it on the computer (bot-link.json, mode 600) is not the person's sign-in to their Cloud. Each computer has its own; one
// computer's never reads or answers another's work. Turning the link off on either side ends that session.
import { createReadStream, createWriteStream, rmSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

import { createDialers, type Dialer, type Dialers } from "../bot-link/dial.ts";
import type { LinkGrants } from "../bot-link/link-grants.ts";
import type { BotLink } from "../bot-link/link.ts";
import { BOTS_PATH, COMMANDS_PATH, DIAL_PATH, FILE_PATH, INVITE_MS, LEVEL_HEADER, PAIR_PATH, PROTOCOL_LEVEL, SEEN_MS, STATE_PATH, SYNC_PATH, cloudOriginAllowed, fileWay, levelOf, linkOriginAllowed, peerKey, placeSchema, syncRequest, type PlaceKind } from "../bot-link/protocol.ts";
import { FILE_MAX_BYTES } from "../../shared/upload-limits.ts";
import { answerAsleep } from "../cloud-power.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const name = z.string().trim().min(1).max(120);
const origin = z.string().max(300).regex(/^https?:\/\/[^/\s]+$/u);
const token = z.string().min(16).max(512);
const switchBody = z.union([
  z.object({ on: z.literal(true), origin, token, name, cloud: placeSchema, account: z.string().max(200).optional() }).strict(),
  /** A link to an own server or computer, beside the others. `name`: what this place is called there. `peer`: that place,
   * as its pairing answered. `environmentId`: the identity the app proved it by, which `peer.id` must be. `via`: `origin`
   * is this computer's end of an SSH tunnel. */
  z.object({ on: z.literal(true), kind: z.enum(["server", "computer"]), origin, token, name, peer: placeSchema, environmentId: z.string().min(1).max(200), via: z.literal("tunnel").optional() }).strict(),
  /** `peer`: one link's key (`links[].key`, with or without the `s` a place's key starts with, or `cloud`); without it,
   * every link this place asks. */
  z.object({ on: z.literal(false), peer: z.string().regex(/^(?:cloud|s?[0-9a-f]{8})$/u).optional() }).strict(),
  /** The app's word on the SSH tunnel one link asks through (`via: "tunnel"`): `up` once the tunnel is up and the server
   * behind it answered as the one the link was made with, `down` the moment it is not. */
  z.object({ tunnel: z.enum(["up", "down"]), peer: z.string().regex(/^s?[0-9a-f]{8}$/u) }).strict(),
  /** `heardAt`: when the app heard the word (this computer's clock): an "asleep" older than the Cloud's own answers parks
   * nothing, and an "awake" older than the link's last park starts nothing. */
  z.object({ cloud: z.enum(["asleep", "awake"]), origin, heardAt: z.number().int().nonnegative().optional() }).strict(),
]);
/** `kind`: what the place that asks is. A server or a computer is always told; a Cloud takes a pairing that does not
 * say as a computer's, as apps from before places had kinds send it, unless it says it reads this version. */
const pairBody = z.object({ computer: placeSchema, name, kind: z.enum(["computer", "server"]).optional(),
  /** The owner's app asks for a one-time pairing that `computer`, a server of theirs, uses itself (`DIAL_PATH` there). */
  invite: z.literal(true).optional() }).strict();
/** What the owner's app tells one of their servers, to link My Cloud (`cloud`: its identity, as the app read it with no
 * sign-in; `name`: what the server is called there), and the app's word on that Cloud's sleep, as how long ago it heard
 * it (each side keeps its own clock). */
const dialBody = z.union([
  z.object({ on: z.literal(true), origin, invite: token, name, cloud: placeSchema, account: z.string().max(200).optional() }).strict(),
  z.object({ on: z.literal(false) }).strict(),
  z.object({ cloud: z.enum(["asleep", "awake"]), origin, heardMsAgo: z.number().int().nonnegative().max(24 * 60 * 60_000) }).strict(),
]);
/** One place's commands grant here, by its key (`links[].key`, with or without the `s`). */
const commandsBody = z.object({ peer: z.string().regex(/^s?[0-9a-f]{8}$/u), on: z.boolean() }).strict();
const KIND_OWED = "send { computer: { id, name }, name, kind: \"computer\" | \"server\" }: say what kind of place is asking.";
const NOT_OWN = "This place is no longer one person's own, so its links to that person's other places ended.";

/** Security: a server asks My Cloud over https only. Plain http to this machine only under a test's own switch, which no
 * install sets. */
const dialOriginAllowed = (where: string): boolean => where.startsWith("https://") ? cloudOriginAllowed(where) : process.env.OMB_TEST_LOOPBACK_CLOUD === "1" && cloudOriginAllowed(where);
/** What marks a session as one computer's link, in the session's `userId`. */
const LINK_USER = "bot-link:";
export const linkSessionUser = (computerId: string): string => `${LINK_USER}${computerId}`.slice(0, 200);
/** What marks a session as a one-time pairing for one server, in the session's `userId`. */
const INVITE_USER = "bot-link-invite:";
export const inviteSessionUser = (serverId: string): string => `${INVITE_USER}${serverId}`;
/** The server a one-time pairing is for, or null for any other sign-in. */
const invitedFor = (auth: RequestAuth): string | null => (auth.kind === "session" && auth.session.userId?.startsWith(INVITE_USER) ? auth.session.userId.slice(INVITE_USER.length) : null);
/** The paths a link's own sign-in may ask. */
const LINK_ROUTES: ReadonlyArray<{ method: string; path: string }> = [{ method: "POST", path: SYNC_PATH }, { method: "GET", path: FILE_PATH }, { method: "PUT", path: FILE_PATH }];
/** Security invariant: a link's sign-in reaches the link's own routes and nothing else, whatever scopes it carries. */
export function linkSessionRefusal(session: { userId?: string }, method: string, path: string): string | null {
  // A one-time pairing pairs one server, and does nothing else.
  if (session.userId?.startsWith(INVITE_USER)) return method === "POST" && path === PAIR_PATH ? null : "This sign-in only pairs one server with its Cloud, once.";
  if (!session.userId?.startsWith(LINK_USER)) return null;
  return LINK_ROUTES.some((route) => route.method === method && route.path === path) ? null : "This sign-in is only for the link between a computer and its Cloud.";
}
/** The standing exchange stays open by design: it is never a request a backup, a restore or an update waits out. */
export const isBotLinkHeldPath = (path: string): boolean => path === SYNC_PATH;

export interface BotLinkRouteDeps {
  link: BotLink;
  /** The first link's dialer. */
  dialer: Dialer;
  /** Every dialer, the first link's among them. Absent: made here. */
  dialers?: Dialers;
  /** Security: this place is still one person's own (nobody else signs in, by a member's or a guest's sign-in). Asked on
   * every pairing and every exchange; once it no longer holds, every link that asks this place ends. Absent: it holds. */
  single?(): boolean;
  /** This server's own identity. */
  environmentId: string;
  /** What this place is. Absent: nothing is asked of a pairing that an older app would not send. */
  kind?: PlaceKind;
  /** The app on this computer: the only caller of the switch. */
  local(auth: RequestAuth): boolean;
  /** This place is one person's own Cloud or server, and `auth` is that person's session. */
  owner(auth: RequestAuth): boolean;
  /** A sign-in for one computer's link alone, as the same person. `invite`: a one-time pairing for that server instead,
   * that ends unused after INVITE_MS. */
  issue(auth: RequestAuth, label: string, computerId: string, invite?: boolean): { token: string; sessionId: string };
  revoke(sessionId: string): void;
  power(): { sleeping(): boolean; sleepSignal(): AbortSignal } | null | undefined;
  /** The link was turned on here. */
  turnedOn?(): void;
  seenMs?: number;
  /** What this place says its version reads; a test stands in for an older Cloud with it. */
  level?: number;
  /** How a server asks My Cloud to pair it, with the one-time pairing its owner's app got there. */
  fetch?: typeof fetch;
  /** On a server or a Cloud: which of the person's other places may run commands here. */
  commands?: LinkGrants;
}

export function createBotLinkRoutes(deps: BotLinkRouteDeps): RouteHandler {
  const { link, dialer } = deps;
  const asks = deps.dialers ?? createDialers(link, dialer);
  /** Security: checked before anything of a link is read or run. False: every place that asks this one is unlinked and
   * its session revoked. */
  const stillOwn = () => {
    if (deps.single?.() !== false) return true;
    link.unpair();
    return false;
  };
  const session = randomUUID();
  const held = new Map<string, () => void>();
  const gone = new Map<string, NodeJS.Timeout>();
  const seen = (peer: string) => {
    link.setOnline(peer, true);
    clearTimeout(gone.get(peer));
    const timer = setTimeout(() => { gone.delete(peer); link.setOnline(peer, false); }, deps.seenMs ?? SEEN_MS);
    timer.unref?.();
    gone.set(peer, timer);
  };
  /** Until the link has something to send, the wait ends, the computer hangs up or asks again, or the Cloud goes to sleep. */
  const hold = (res: ServerResponse, peer: string, ack: number, wait: number, sleep: AbortSignal | undefined) => new Promise<void>((resolve) => {
    held.get(peer)?.();
    const done = () => { clearTimeout(timer); stop(); res.off("close", done); sleep?.removeEventListener("abort", done); if (held.get(peer) === done) held.delete(peer); resolve(); };
    const timer = setTimeout(done, wait);
    const stop = link.onOutgoing((changed) => { if (changed === peer && (!link.has(peer) || link.hasOutgoing(peer, ack))) done(); });
    res.on("close", done);
    sleep?.addEventListener("abort", done, { once: true });
    held.set(peer, done);
  });
  const state = () => {
    asks.tidy();
    const status = link.status();
    if (!status.on) return status;
    return { ...status, ...(status.role === "dialer" ? dialer.state() : {}),
      links: status.links.map((one) => { const asking = one.role === "dialer" ? asks.of(one.key)?.state() : undefined;
        return asking ? { ...one, asleep: asking.asleep, needsPairing: asking.needsPairing, ...(asking.held !== undefined ? { held: asking.held } : {}), ...(asking.changed ? { changed: true } : {}) } : one; }) };
  };
  /** Links this place asks are turned off: these, or (`all`) every one. Each end is written down before its place is
   * asked, so a server stopped mid-way tells it later (when the app next says it is awake); a Cloud the app says sleeps is
   * not woken to be told. Security: only a Cloud is told here. A server or a computer ends without a word to its address,
   * and nothing is kept to say there later: what answers there may not be the place the link was made with (an SSH
   * tunnel's port while it is down, a server set up again), and the link's sign-in is not sent to it to find out. The app
   * tells that place itself, over the person's own sign-in there, once it read who answers. */
  const endHere = async (peers: readonly string[], all = false) => {
    const ended: string[] = [];
    const clouds = new Set(link.dials().filter((one) => one.cloud).map((one) => one.peer));
    for (const peer of peers) {
      const target = link.targetOf(peer), asking = asks.of(peer), sleeping = asking?.state().asleep === true;
      await asking?.stop();
      if (!clouds.has(peer)) link.turnOff(true, peer);
      else if (target && !sleeping) ended.push(target.origin);
    }
    if (all) link.turnOff(false); else for (const peer of peers) link.turnOff(false, peer);
    asks.tidy();
    for (const origin of new Set(ended)) await dialer.tellEnded(origin);
  };
  const dialed = () => link.dials().map((one) => one.peer);
  /** Security: the owner's own sign-in, as their app or a browser of theirs holds it: never a script's token, a sign-in
   * opened with a share link, one of a link or a one-time pairing, or a program on this machine (an SSH tunnel's caller
   * is one). */
  const ownersOwn = (auth: RequestAuth): auth is Extract<RequestAuth, { kind: "session" }> => auth.kind === "session" && deps.owner(auth) && !auth.session.token && !auth.session.fixedTerm
    && !auth.session.audience && !auth.session.moveIn && !auth.session.userId?.startsWith(LINK_USER) && invitedFor(auth) === null;
  /** One-time pairings already used here: refused even while a request that used one is still being read. */
  const used = new Set<string>();
  /** One-time pairings made here and not used yet, by the server each is for: ended when the owner's app unpairs it. */
  const minted = new Map<string, Set<string>>();
  const unmint = (serverId: string, sessionId?: string) => {
    const made = minted.get(serverId);
    if (!made) return;
    for (const id of sessionId ? [sessionId] : [...made]) { made.delete(id); if (!sessionId) deps.revoke(id); }
    if (!made.size) minted.delete(serverId);
  };
  /** The link this server asks My Cloud by, if any, and every Cloud it asks. */
  const cloudLink = () => link.dials().find((one) => one.cloud) ?? null;
  const cloudDials = () => link.dials().filter((one) => one.cloud).map((one) => one.peer);
  const ago = (at: unknown) => (typeof at === "number" && Number.isFinite(at) ? { ms: Math.max(0, Date.now() - at) } : null);
  /** What the owner's app reads of this server's link to My Cloud. Never a sign-in. */
  const dialState = () => {
    const known = cloudLink(), target = known ? link.targetOf(known.peer) : null;
    if (!known || !target) return { on: false as const };
    const asking = asks.of(known.peer)?.state(), status = link.status(), account = status.on ? status.links.find((one) => one.key === known.peer)?.account : undefined;
    const parked = ago(asking?.parkedAt), answered = ago(asking?.answeredAt);
    return { on: true as const, origin: target.origin, ...(account ? { account } : {}), place: { id: link.identityOf(known.peer) ?? "", name: link.placeName(known.peer) }, online: link.online(known.peer),
      asleep: asking?.asleep === true, needsPairing: asking?.needsPairing === true, ...(parked ? { parkedMsAgo: parked.ms } : {}), ...(answered ? { answeredMsAgo: answered.ms } : {}) };
  };
  /** The places linked here now whose work a grant decides: a server's or a Cloud's (a computer's runs at the bot's own
   * level here, grant or not). Never an address or a sign-in. */
  const grantable = () => { const status = link.status(); return status.on ? status.links.filter((one) => one.kind === "server" || one.kind === "cloud") : []; };
  const commandsState = (grants: LinkGrants) => ({ places: grantable().map((one) => ({ key: one.key, kind: one.kind, id: one.environmentId, name: one.name, on: grants.granted(one.key) })) });
  /** On a server or a Cloud: its owner reads and sets which of their other places may run commands here
   * (link-grants.ts). Security: only the owner's own sign-in, while this place is still theirs alone; only a place linked
   * here now as a server or a Cloud; turning one on is the person's own act, never a link's or the switch's. */
  async function commandsAt(req: Parameters<RouteHandler>[0]["req"], res: ServerResponse, method: string, auth: RequestAuth, json: Parameters<RouteHandler>[0]["json"], readBody: Parameters<RouteHandler>[0]["readBody"]) {
    const grants = deps.commands;
    if (!grants || (deps.kind !== "server" && deps.kind !== "cloud")) { req.resume(); return json(res, 403, { error: "Only a server or a Cloud of the person's own keeps which places may run commands on it." }); }
    if (!ownersOwn(auth)) { req.resume(); return json(res, 403, { error: "Only this place's owner, signed in from their own app, can let their other places run commands here." }); }
    if (!stillOwn()) { req.resume(); return json(res, 403, { error: NOT_OWN }); }
    if (method === "GET") { req.resume(); return json(res, 200, commandsState(grants)); }
    if (method !== "PUT") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
    const body = commandsBody.safeParse(await readBody(req, 4 * 1024));
    if (!body.success) return json(res, 400, { error: "send { peer, on }" });
    const peer = body.data.peer.replace(/^s/u, "");
    if (!grantable().some((one) => one.key === peer)) return json(res, 404, { error: "That place is not linked to this one now, so there is nothing to let it do here." });
    try { grants.set(peer, body.data.on); } catch { return json(res, 500, { error: "That couldn't be saved on this place. Try again." }); }
    return json(res, 200, commandsState(grants));
  }
  /** On a server: its owner's app has it link My Cloud with a one-time pairing, ends that link, or passes on the Admin's
   * word on the Cloud's sleep. The pairing is used here, once, at the address the app named, and must answer as the Cloud
   * the app read there; the sign-in it gives is kept here and never answered. */
  async function dial(req: Parameters<RouteHandler>[0]["req"], res: ServerResponse, method: string, auth: RequestAuth, json: Parameters<RouteHandler>[0]["json"], readBody: Parameters<RouteHandler>[0]["readBody"]) {
    if (deps.kind !== "server") { req.resume(); return json(res, 403, { error: "Only a server of the person's own links My Cloud this way." }); }
    if (!ownersOwn(auth)) { req.resume(); return json(res, 403, { error: "Only this server's owner, signed in from their own app, can link it to their Cloud." }); }
    if (!stillOwn()) { req.resume(); return json(res, 403, { error: NOT_OWN }); }
    if (method === "GET") { req.resume(); return json(res, 200, dialState()); }
    if (method !== "PUT") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
    const body = dialBody.safeParse(await readBody(req, 16 * 1024));
    if (!body.success) return json(res, 400, { error: "send { on: true, origin, invite, name, cloud: { id, name } }, { on: false } or { cloud: \"asleep\" | \"awake\", origin, heardMsAgo }" });
    const known = cloudLink();
    if ("cloud" in body.data && !("on" in body.data)) {
      const { cloud: word, origin: where, heardMsAgo } = body.data, heardAt = Date.now() - heardMsAgo;
      if (word === "awake") await dialer.tellEnded(where);
      if (known && link.targetOf(known.peer)?.origin === where) { if (word === "asleep") asks.of(known.peer)?.sleep(heardAt); else asks.of(known.peer)?.start({ heardAt }); }
      return json(res, 200, dialState());
    }
    if (!("on" in body.data) || !body.data.on) { await endHere(cloudDials()); return json(res, 200, dialState()); }
    const { origin: where, invite, name: called, cloud, account } = body.data;
    if (!dialOriginAllowed(where)) return json(res, 400, { error: "The Cloud's address must be https." });
    if (link.roleOf(peerKey(cloud.id)) === "acceptor") return json(res, 409, { error: "That place is linked to this one already, from its own side." });
    const ask = deps.fetch ?? fetch;
    type Paired = { token?: unknown; place?: unknown } | null;
    let paired: Paired = null, status = 0;
    try {
      const response = await ask(`${where}${PAIR_PATH}`, { method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${invite}`, origin: where, [LEVEL_HEADER]: String(PROTOCOL_LEVEL) },
        body: JSON.stringify({ computer: { id: deps.environmentId, name: called }, name: cloud.name, kind: "server" }) });
      status = response.status;
      paired = await response.json().catch(() => null) as Paired;
    } catch { return json(res, 502, { error: "My Cloud could not be reached from this server. Try again in a moment." }); }
    const issued = typeof paired?.token === "string" ? paired.token : null, place = placeSchema.safeParse(paired?.place);
    /** The sign-in that place just gave has no keeper here: it is told the link is over. */
    const giveBack = () => ask(`${where}${SYNC_PATH}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000), headers: { "content-type": "application/json", authorization: `Bearer ${issued}`, origin: where },
      body: JSON.stringify({ ack: 0, frames: [{ t: "bye" }], wait: 0 }) }).then((answer) => answer.body?.cancel(), () => {});
    if (!issued || !place.success) return json(res, 502, { error: `My Cloud did not pair this server (it answered ${status}).` });
    // Security: the place that answers is the Cloud the app read at that address, or nothing of it is kept.
    if (place.data.id !== cloud.id) { await giveBack(); return json(res, 502, { error: "Another place answered at My Cloud's address, so this server did not link it." }); }
    const refused = link.turnOn({ self: { id: deps.environmentId, name: called }, origin: where, token: issued, peer: place.data, kind: "cloud", dialed: true, ...(account ? { account } : {}) });
    if (refused) { await giveBack(); return json(res, 409, { error: refused }); }
    // One Cloud at a time: a link to the one before (another address, or My Cloud set up again at the same one) ends.
    const linked = peerKey(place.data.id);
    await endHere(cloudDials().filter((peer) => peer !== linked));
    deps.turnedOn?.();
    asks.of(linked)?.start();
    return json(res, 200, dialState());
  }

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path !== STATE_PATH && path !== PAIR_PATH && path !== SYNC_PATH && path !== FILE_PATH && path !== BOTS_PATH && path !== DIAL_PATH && path !== COMMANDS_PATH) return PASS;
    res.setHeader("cache-control", "no-store");
    if (path === DIAL_PATH) return dial(req, res, method, auth, json, readBody);
    if (path === COMMANDS_PATH) return commandsAt(req, res, method, auth, json, readBody);

    if (path === BOTS_PATH) {
      req.resume();
      if (!deps.local(auth)) return json(res, 403, { error: "Only the app on this computer lists its other places' bots." });
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      // Names and looks only, as each place told this one: no message, address or sign-in.
      return json(res, 200, { bots: link.linked().map(({ id, peer, place, kind, online, bot }) => ({ id, home: { id: place.id, key: peer, kind, name: place.name, online }, botId: bot.id, name: bot.name,
        ...(bot.title ? { title: bot.title } : {}), ...(bot.color ? { color: bot.color } : {}), ...(bot.mascotBody ? { mascotBody: bot.mascotBody } : {}),
        ...(bot.mascotFaceColor ? { mascotFaceColor: bot.mascotFaceColor } : {}), ...(bot.mascotBodyColor ? { mascotBodyColor: bot.mascotBodyColor } : {}), ...(bot.mascotMaterial ? { mascotMaterial: bot.mascotMaterial } : {}),
        ...(bot.chief ? { chiefOfStaff: true } : {}), ...(bot.threadId ? { threadId: bot.threadId } : {}) })) });
    }

    if (path === STATE_PATH) {
      if (!deps.local(auth)) { req.resume(); return json(res, 403, { error: "Only the app on this computer can turn the link to the Cloud on or off." }); }
      if (method === "GET") return json(res, 200, state());
      if (method !== "PUT") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      const body = switchBody.safeParse(await readBody(req, 16 * 1024));
      if (!body.success) return json(res, 400, { error: "send { on: true, origin, token, name, cloud: { id, name } }, { on: true, kind, origin, token, name, peer: { id, name }, environmentId }, { on: false, peer? }, { tunnel: \"up\" | \"down\", peer } or { cloud: \"asleep\" | \"awake\", origin }" });
      if ("tunnel" in body.data) {
        const peer = body.data.peer.replace(/^s/u, ""), asking = link.dials().some((one) => one.peer === peer && one.tunnel) ? asks.of(peer) : null;
        if (body.data.tunnel === "up") asking?.release(); else asking?.hold();
        return json(res, 200, state());
      }
      if (!("on" in body.data)) {
        // The word is one Cloud's: a link to another place is not told it.
        // A word that does not say when the app heard it is too old to act on: nothing is sent or parked for it.
        const { cloud: word, origin: where, heardAt } = body.data;
        if (word === "awake" && heardAt !== undefined) await dialer.tellEnded(where);
        for (const { peer, cloud } of link.dials()) {
          if (!cloud || link.targetOf(peer)?.origin !== where) continue;
          if (word === "asleep") asks.of(peer)?.sleep(heardAt); else if (heardAt !== undefined) asks.of(peer)?.start({ heardAt });
        }
        return json(res, 200, state());
      }
      if (!body.data.on) {
        const named = body.data.peer;
        if (named === undefined) { await endHere(dialed(), true); return json(res, 200, link.status()); }
        const peer = named === "cloud" ? link.dials().find((one) => one.cloud)?.peer : named.replace(/^s/u, "");
        if (peer && link.roleOf(peer) === "dialer") await endHere([peer]);
        return json(res, 200, state());
      }
      const place = "cloud" in body.data ? body.data.cloud : body.data.peer, key = peerKey(place.id);
      if (link.roleOf(key) === "acceptor") return json(res, 409, { error: "That place is linked to this one already, from its own side." });
      if ("cloud" in body.data) {
        if (!cloudOriginAllowed(body.data.origin)) return json(res, 400, { error: "The Cloud's address must be https." });
        const before = link.cloudPeer();
        if (before && link.dial()?.origin !== body.data.origin) await endHere([before]);
      } else {
        if (body.data.environmentId !== place.id) return json(res, 400, { error: "That place is not the one this link was made for." });
        if (!linkOriginAllowed(body.data.origin)) return json(res, 400, { error: "That place's address must be https, this computer's own, or one inside your Tailscale network." });
        if (body.data.via && !(body.data.origin.startsWith("http://") && cloudOriginAllowed(body.data.origin))) return json(res, 400, { error: "An SSH tunnel's address is this computer's own." });
      }
      const refused = link.turnOn({ self: { id: deps.environmentId, name: body.data.name }, origin: body.data.origin, token: body.data.token, peer: place,
        ...("cloud" in body.data ? (body.data.account ? { account: body.data.account } : {}) : { kind: body.data.kind, ...(body.data.via ? { via: body.data.via } : {}) }) });
      if (refused) return json(res, 409, { error: refused });
      deps.turnedOn?.();
      // The app pairs through a tunnel only while it is up, so its word that it is comes with the link.
      asks.of(key)?.release();
      asks.of(key)?.start();
      // That place is awake (it just paired): an earlier link to it that ended while it could not be told is ended there now.
      void dialer.tellEnded(body.data.origin);
      return json(res, 200, state());
    }

    if (path === PAIR_PATH) {
      // Security: a one-time pairing is spent as it arrives, whatever follows; it pairs only the server it was made for, as
      // a server, and nothing else.
      const invited = invitedFor(auth);
      if (invited !== null && auth.kind === "session") {
        const spent = used.has(auth.session.id);
        used.add(auth.session.id);
        deps.revoke(auth.session.id);
        unmint(invited, auth.session.id);
        if (spent || method !== "POST" || !deps.owner(auth)) { req.resume(); return json(res, 403, { error: "This one-time pairing was used already, or is not for this." }); }
      } else if (!deps.owner(auth)) { req.resume(); return json(res, 403, { error: "Only this place's owner can link their computer to it." }); }
      if (method === "DELETE") {
        req.resume();
        const computer = url.searchParams.get("computer") ?? undefined;
        // A one-time pairing for it that was never used ends too.
        if (computer) unmint(computer); else for (const serverId of minted.keys()) unmint(serverId);
        link.unpair(computer && computer.length <= 200 ? computer : undefined);
        return json(res, 200, { ok: true });
      }
      if (method !== "POST") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      if (!stillOwn()) { req.resume(); return json(res, 403, { error: NOT_OWN }); }
      const body = pairBody.safeParse(await readBody(req, 16 * 1024));
      if (!body.success) return json(res, 400, { error: "send { computer: { id, name }, name }" });
      // Security: a place that does not say what it is would be taken for the person's computer, whose work runs here at
      // the bot's own level (server/bot-link/far-side.ts), so only a pairing an app from before kinds could send goes without.
      if (!body.data.kind && ((deps.kind && deps.kind !== "cloud") || levelOf(req.headers[LEVEL_HEADER]) >= 3)) return json(res, 400, { error: KIND_OWED });
      if (invited !== null && (body.data.kind !== "server" || body.data.invite || body.data.computer.id !== invited)) return json(res, 403, { error: "This one-time pairing is for another server." });
      if (link.roleOf(peerKey(body.data.computer.id)) === "dialer") return json(res, 409, { error: "This place is linked to that place already, from its own side." });
      const self = { id: deps.environmentId, name: body.data.name };
      if (body.data.invite) {
        // Only for a server, asked by the owner's own sign-in: a one-time pairing, never this place's link itself.
        // Only My Cloud makes them: a server is linked by a server of its own only through the owner's app.
        if (deps.kind !== "cloud") return json(res, 403, { error: "Only My Cloud makes a one-time pairing for a server." });
        if (body.data.kind !== "server" || !ownersOwn(auth)) return json(res, 403, { error: "Only the owner's own app can ask for a one-time pairing, and only for a server of theirs." });
        const made = deps.issue(auth, `Pairing ${body.data.computer.name}`, body.data.computer.id, true);
        minted.set(body.data.computer.id, (minted.get(body.data.computer.id) ?? new Set()).add(made.sessionId));
        return json(res, 200, { invite: made.token, place: self, expiresInMs: INVITE_MS });
      }
      const issued = deps.issue(auth, `Bot link · ${body.data.computer.name}`, body.data.computer.id);
      const paired = link.pair({ self, sessionId: issued.sessionId, computer: body.data.computer, ...(body.data.kind ? { kind: body.data.kind } : {}) });
      if (!paired) { deps.revoke(issued.sessionId); return json(res, 409, { error: "This Cloud already links as many computers as it can. Turn the link off on one of them first." }); }
      held.get(paired.peer)?.();
      if (paired.replaced) deps.revoke(paired.replaced);
      deps.turnedOn?.();
      return json(res, 200, { token: issued.token, place: self });
    }

    const peer = auth.kind === "session" ? link.peerOfSession(auth.session.id) : null;
    if (!peer) { req.resume(); return json(res, 403, { error: "This link is off. Turn it on again in the app." }); }
    if (!stillOwn()) { req.resume(); return json(res, 403, { error: NOT_OWN }); }
    if (path === FILE_PATH) {
      const id = url.searchParams.get("id") ?? "", way = fileWay.safeParse(url.searchParams.get("way")), index = Number(url.searchParams.get("index")), fileName = url.searchParams.get("name") ?? "";
      if (!id || id.length > 200 || !way.success || !Number.isInteger(index) || !fileName || fileName.length > 255) { req.resume(); return json(res, 400, { error: "send id, way, index and name" }); }
      if (deps.power()?.sleeping()) { req.resume(); return answerAsleep(res, json); }
      seen(peer);
      if (method === "GET" && url.searchParams.has("probe")) return json(res, 200, { have: link.holds(peer, id, way.data, index, fileName, Number(url.searchParams.get("bytes"))) });
      if (method === "GET") {
        const file = link.outgoingFile(peer, id, way.data, index);
        let bytes = -1;
        try { if (file) bytes = statSync(file.path).size; } catch { /* no longer kept */ }
        if (!file || bytes < 0) return json(res, 404, { error: "that file is no longer kept" });
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes) });
        await pipeline(createReadStream(file.path), res).catch(() => {});
        return;
      }
      if (method !== "PUT") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      const to = link.incoming(peer, id, way.data, index, fileName);
      if (!to) { req.resume(); return json(res, 409, { error: "that file is not wanted here any more" }); }
      let taken = 0;
      const capped = new Transform({ transform(chunk: Buffer, _encoding, done) { taken += chunk.length; done(taken > FILE_MAX_BYTES ? new Error("too large") : null, chunk); } });
      try {
        await pipeline(req, capped, createWriteStream(to, { mode: 0o600 }));
      } catch {
        rmSync(to, { force: true });
        if (res.destroyed) return;
        return json(res, taken > FILE_MAX_BYTES ? 413 : 400, { error: taken > FILE_MAX_BYTES ? `a file may be at most ${Math.round(FILE_MAX_BYTES / (1024 * 1024))} MB` : "the file did not arrive whole" });
      }
      return json(res, 200, { ok: true });
    }
    if (method !== "POST") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
    const body = syncRequest.safeParse(await readBody(req, 4 * 1024 * 1024));
    if (!body.success) return json(res, 400, { error: "send { ack, frames, wait }" });
    const power = deps.power();
    if (power?.sleeping()) return answerAsleep(res, json);
    seen(peer);
    // Each side says what its version reads; a computer on the first version says nothing and is sent only what that reads.
    link.setLevel(peer, levelOf(req.headers[LEVEL_HEADER]));
    if ((deps.level ?? PROTOCOL_LEVEL) > 1) res.setHeader(LEVEL_HEADER, String(deps.level ?? PROTOCOL_LEVEL));
    if (body.data.fresh) link.sessionStarted(peer);
    link.receive(peer, body.data.frames);
    const linked = () => auth.kind === "session" && link.peerOfSession(auth.session.id) === peer;
    if (!linked()) { clearTimeout(gone.get(peer)); gone.delete(peer); return json(res, 200, { session, frames: [] }); }
    if (body.data.wait > 0 && !link.hasOutgoing(peer, body.data.ack)) await hold(res, peer, body.data.ack, body.data.wait, power?.sleepSignal());
    if (power?.sleeping()) return answerAsleep(res, json);
    if (res.writableEnded || res.destroyed) return;
    if (!stillOwn()) return json(res, 403, { error: NOT_OWN });
    if (!linked()) return json(res, 403, { error: "This link is off. Turn it on again in the app." });
    seen(peer);
    return json(res, 200, { session, frames: link.outgoing(peer, body.data.ack) });
  };
}
