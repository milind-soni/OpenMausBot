// A My Cloud bot opened in place on this computer's page. The page talks only to this computer's own server, as for any
// bot: what it asks of a bot whose id carries My Cloud's key (shared/place-ids.ts) is forwarded here to My Cloud, as the
// person, with the owner session the desktop app opened there for this purpose. The page never learns My Cloud's address
// or that session: main hands both to this server over its private port (no HTTP route sets them), they live in this
// process's memory only, and every answer is rebuilt here from My Cloud's body with its ids in this page's names.
//
// The whole bot goes through, and nothing else (place-routes.ts, which also lists what is refused and why): every route
// about a bot main said the person opened here (over the private port, after its session), its conversations and its
// files, and the page's uploads for its chat (placeUploadPath), which the place keeps where the bot reads them. A
// request about any other bot of the place, or a body or query that names one (or a conversation no open bot has), is
// answered here and never forwarded. The panel's reads of the place itself are the place's own answers, cut to
// what it draws (place-models.ts, place-catalogs.ts); the place's account, settings, keys and other bots never are.
//
// Who may ask: only the app's own window, by the desktop capability Chromium adds to its requests below JavaScript, from
// this server's own page (the same proof request-auth.ts asks of a change). A shell, a phone, a remote session, a bot's
// browser or another site never reaches My Cloud through here, reads included.
//
// A bot on a server of the person's own (`s<8 hex>:<id>`) goes the same way, through the same routes, and one more: a
// new bot made there (`POST /api/places/<key>/bots`, forwarded as that server's `POST /api/bots` and nothing else),
// asked for by name at most, so the server makes it with its own defaults and nothing of this computer's goes with it.
// Security: this server cannot tell whose a server is; the desktop app can (electron/own-places.mjs), and a server's
// key is forwarded only while main has handed this process a session for it over the private port. Any other key is
// answered here and never forwarded.
import { timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { BOT_ID_KEYS, CLOUD_PLACE, idsNamed, intoPlace, isPlaceKey, outOfPlace, ownId, placeKeyOf, placeOfBotsPath, placeOfEventsPath, placeOfModelsPath, placeOfUploadPath, type PlaceKey } from "../../shared/place-ids.ts";
import { messageFileDisposition } from "../message-file.ts";
import { desktopParent } from "../parent-port.ts";
import { fromOwnPage } from "../request-auth.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { writeBytes } from "../write-bytes.ts";
import { PASS, type RouteContext, type RouteHandler } from "../routes/pass.ts";
import { placeModels } from "./place-models.ts";
import { connectedApps, librarySkill, placeCatalogOf, routineBot, routinesOf, type PlaceCatalog } from "./place-catalogs.ts";
import { botOfPath, OWN_ID, placedRequest, placeRoute, type PlaceAnswer } from "./place-routes.ts";

export { placedPath, placedRequest } from "./place-routes.ts";

const OWNER_HEADER = "x-openmausbot-desktop-owner";
const CLOUD_POWER_HEADER = "x-omb-cloud-power";
const BACKGROUND_HEADER = "x-omb-background";
const SESSION_TOKEN = /^omb_sess_[\w-]{8,256}$/;
/** How long one forwarded request may take: a send on a Cloud that has to start first takes about 20 s. */
const REQUEST_MS = 90_000;
/** How long a file's bytes may stall once they started coming: a big download runs as long as it keeps moving. */
const IDLE_MS = 60_000;
/** Headers of My Cloud's file answers that the page reads: a folder's list, a link a player can play, a kept original. */
const PAGE_FILE_HEADERS = ["x-openmausbot-folder", "x-openmausbot-media", "x-openmausbot-kept-original"];
const BODY_MAX = 4_000_000;
const REFUSED_BODY = Symbol("refused");
/** The most file names kept to send back a message that names one. */
const FILES_KEPT = 5_000;
/** The most conversations kept known to be the open bot's. */
const THREADS_KEPT = 20_000;
/** How often a conversation no open bot is known to have sends the place a look at those bots again. */
const RELOOK_MS = 5_000;
/** The keys of a place's answer that name the bot's own conversations (never one it came from). */
const OWN_THREAD_KEYS = new Set(["threadId", "mainThreadId", "threadIds"]);

/** The frames of My Cloud's stream that are about one bot's conversations. Anything else (its other bots, its rooms,
 * routines, settings, notifications, queues) is never this page's to apply. */
const BOT_FRAMES = new Set(["message", "message.patch", "thread"]);

/** What a new bot on a server of the person's own may be asked for. Security: nothing else of this computer's (its New
 * bot defaults, a model, a folder, tools, an id) is ever sent: the server makes the bot with its own defaults. */
const NEW_BOT_FIELDS = new Set(["name"]);
const NEW_BOT_NAME_MAX = 80;
const newBotAsked = (body: unknown): boolean => record(body) && Object.keys(body).every((key) => NEW_BOT_FIELDS.has(key))
  && (body.name === undefined || (typeof body.name === "string" && body.name.length <= NEW_BOT_NAME_MAX));

/** `name`: what the person calls a server of their own, for the words of a refusal. My Cloud has none. */
export interface PlaceSession { origin: string; token: string; name?: string }

/** A refusal's words for a place that has a name of its own. */
const NAMED: Partial<Record<UserErrorKey, UserErrorKey>> = {
  "serverError.place.unsupported": "serverError.place.unsupportedAt",
  "serverError.place.offline": "serverError.place.offlineAt",
  "serverError.place.signIn": "serverError.place.signInAt",
};
const NAME_MAX = 80;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A message main sends this server over its private port: a place's address and the owner session for it, or none.
 * The place it is for is the message's `place`. */
export function parsePlaceSession(message: unknown): PlaceSession | null | undefined {
  if (!record(message) || message.type !== "openmausbot:place-session" || !isPlaceKey(message.place)) return undefined;
  if (message.token === null) return null;
  if (typeof message.origin !== "string" || typeof message.token !== "string" || !SESSION_TOKEN.test(message.token)) return undefined;
  let origin: URL;
  try { origin = new URL(message.origin); } catch { return undefined; }
  if ((origin.protocol !== "https:" && origin.protocol !== "http:") || origin.origin !== message.origin) return undefined;
  const name = message.place !== CLOUD_PLACE && typeof message.name === "string" ? message.name.trim().slice(0, NAME_MAX) : "";
  return { origin: origin.origin, token: message.token, ...(name ? { name } : {}) };
}

/** The one My Cloud stream frame, if this page applies it for the bot `own` (My Cloud's id), with the conversations it
 * learned from it. */
export function frameForBot(frame: unknown, own: string, threads: Set<string>): unknown | null {
  if (!record(frame) || typeof frame.kind !== "string") return null;
  switch (frame.kind) {
    case "hello": case "ping": case "power": return frame;
    case "bot": {
      const bot = frame.bot;
      if (!record(bot) || bot.id !== own) return null;
      learnThreads(bot, threads);
      return frame;
    }
    case "bot.deleted": return frame.botId === own ? frame : null;
    case "runtime": return record(frame.event) && typeof frame.event.threadId === "string" && threads.has(frame.event.threadId) ? frame : null;
    default: return BOT_FRAMES.has(frame.kind) && typeof frame.threadId === "string" && threads.has(frame.threadId) ? frame : null;
  }
}

function learnThreads(bot: Record<string, unknown>, threads: Set<string>): void {
  if (typeof bot.threadId === "string") threads.add(bot.threadId);
  if (typeof bot.mainThreadId === "string") threads.add(bot.mainThreadId);
  if (Array.isArray(bot.tasks)) for (const task of bot.tasks) if (record(task) && typeof task.threadId === "string") threads.add(task.threadId);
}

/** Image kinds a page may draw inline from My Cloud: raster pictures only, never SVG (it can carry script). */
const INLINE_IMAGE = /^image\/(?:png|jpeg|gif|webp|avif|bmp)$/i;
const INLINE_AUDIO = /^audio\//i;

/** The `; filename*=` of a header, written again from the name it holds: never one spelled inside the quoted `filename`, and
 * nothing when it is not valid. */
function encodedFileName(disposition: string): string {
  const encoded = /;\s*filename\*=UTF-8''([\w%.~-]{1,3000})\s*(?:;|$)/i.exec(disposition.replace(/"(?:\\.|[^"\\])*"/g, '""'))?.[1];
  try { return encoded ? messageFileDisposition(decodeURIComponent(encoded)).replace(/^.*(?=; filename\*=)/, "") : ""; } catch { return ""; }
}

/** The headers My Cloud's bytes are served with on this server's own (trusted) origin: never sniffed, never run, and
 * anything but a raster picture or a sound is a download, whatever My Cloud said it was. */
export function servedFileHeaders(upstream: Pick<Response, "headers">): Record<string, string> {
  const type = (upstream.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
  const headers: Record<string, string> = {
    "content-type": type, "cache-control": "private, no-store",
    "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'",
  };
  for (const name of ["content-length", "content-range", "accept-ranges"]) {
    const value = upstream.headers.get(name);
    if (value && /^[\w ,=/*-]{1,200}$/.test(value)) headers[name] = value;
  }
  for (const name of PAGE_FILE_HEADERS) if (upstream.headers.get(name) === "1") headers[name] = "1";
  if (!INLINE_IMAGE.test(type) && !INLINE_AUDIO.test(type)) {
    const disposition = upstream.headers.get("content-disposition") ?? "";
    const named = /filename\*?=(?:UTF-8'')?"?([^";]{1,200})"?/i.exec(disposition)?.[1];
    const safe = named ? named.replace(/[^\w .()-]/g, "_") : "";
    headers["content-disposition"] = `attachment${safe ? `; filename="${safe}"` : ""}${encodedFileName(disposition)}`;
  }
  return headers;
}

/** Writes `chunk`, waiting for the page to take what it was sent before more is read from My Cloud. False once the page
 * has gone. */
async function written(res: ServerResponse, chunk: string | Uint8Array): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return false;
  if (writeBytes(res, chunk)) return true;
  return new Promise((done) => {
    const drained = () => { res.off("close", closed); done(true); };
    const closed = () => { res.off("drain", drained); done(false); };
    res.once("drain", drained);
    res.once("close", closed);
  });
}

/** My Cloud's stream events, as the page gets them: only the bot's frames, in its ids, each written once the page took
 * the last. Nothing is written once `signal` aborts (the session changed or went), even an event already read. */
export async function relayFrames(events: AsyncIterable<{ id: string | null; data: string }>, { bot, threads, signal, remember = () => {}, write }: {
  bot: string; threads: Set<string>; signal: AbortSignal; remember?: (name: string, path: string) => void; write: (chunk: string) => Promise<boolean>;
}, place: PlaceKey = CLOUD_PLACE): Promise<void> {
  for await (const event of events) {
    if (signal.aborted) return;
    let frame: unknown;
    try { frame = JSON.parse(event.data); } catch { continue; }
    const kept = frameForBot(frame, bot, threads);
    if (kept === null) continue;
    if (!(await write(`${event.id ? `id: ${event.id}\n` : ""}data: ${JSON.stringify(intoPlace(kept, remember, place))}\n\n`))) return;
  }
}

/** Events in the text/event-stream format, one at a time as their blank line arrives: never held for more. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id: string | null; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "", data: string[] = [], id: string | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r\n|\r|\n/);
      pending = lines.pop()!;
      for (const line of lines) {
        if (line === "") {
          if (data.length) yield { id, data: data.join("\n") };
          data = [];
          id = null;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const text = colon < 0 ? "" : line.slice(line[colon + 1] === " " ? colon + 2 : colon + 1);
        if (field === "data") data.push(text);
        else if (field === "id" && !text.includes("\0")) id = text;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * `fetch`: requests to the places. A place's session arrives with `setSession` (main, over the private port) and goes
 * with `setSession(null)`; the app's capability with `setOwnerToken`.
 */
export function createPlaceProxy({ fetch: fetchImpl = globalThis.fetch as Fetch, requestMs = REQUEST_MS, idleMs = IDLE_MS }: { fetch?: Fetch; requestMs?: number; idleMs?: number } = {}) {
  const sessions = new Map<PlaceKey, PlaceSession>();
  /** Each server's name as main last gave it, kept past its session: a conversation still on screen after the session
   * went is told about that server, never about My Cloud. */
  const names = new Map<PlaceKey, string>();
  /** Every live stream open on a place's session: a new session, or none, ends them all at once. */
  const streams = new Map<PlaceKey, Set<AbortController>>();
  let ownerToken: string | null = null;
  const files = new Map<PlaceKey, Map<string, string>>();
  const filesOf = (place: PlaceKey) => { let kept = files.get(place); if (!kept) { kept = new Map(); files.set(place, kept); } return kept; };
  const remember = (place: PlaceKey) => (name: string, path: string) => {
    const kept = filesOf(place);
    kept.delete(name);
    kept.set(name, path);
    if (kept.size > FILES_KEPT) kept.delete(kept.keys().next().value!);
  };
  const recall = (place: PlaceKey) => (name: string) => files.get(place)?.get(name);
  /** The bot of each place open here, by its own id there, as main last said (over the private port): nothing about
   * any other bot of that place is forwarded. */
  const opened = new Map<PlaceKey, Set<string>>();
  /** The conversations each place's answers said are its open bot's, by their own ids there. */
  const threads = new Map<PlaceKey, Set<string>>();
  const relooked = new Map<PlaceKey, number>();
  const threadsOf = (place: PlaceKey) => { let kept = threads.get(place); if (!kept) { kept = new Set(); threads.set(place, kept); } return kept; };
  const isOpen = (place: PlaceKey, own: string) => opened.get(place)?.has(own) === true;
  const learn = (place: PlaceKey, body: unknown) => {
    const kept = threadsOf(place);
    for (const [key, id] of idsNamed(body)) if (OWN_THREAD_KEYS.has(key)) { kept.delete(id); kept.add(id); }
    while (kept.size > THREADS_KEPT) kept.delete(kept.values().next().value!);
  };
  const forget = (place: PlaceKey) => { opened.delete(place); threads.delete(place); relooked.delete(place); files.delete(place); };

  /** A server answered that the session is no longer good there (the person signed out, or removed the device): it is
   * dropped here at once, with its streams, and never sent again. Main opens a new one on the page's next ask. */
  const spent = (place: PlaceKey, own: PlaceSession, upstream: Response): void => {
    if (upstream.status !== 401 || place === CLOUD_PLACE || sessions.get(place) !== own) return;
    for (const stop of streams.get(place) ?? []) stop.abort();
    sessions.delete(place);
    forget(place);
  };

  /** Whether `thread` (its own id there) is a conversation of a bot of the place open here. One no answer said so yet
   * (this server started again since, or the bot made it meanwhile) has the open bots read again, now and then. */
  async function knowsThread(place: PlaceKey, own: PlaceSession, thread: string): Promise<boolean> {
    if (threads.get(place)?.has(thread)) return true;
    if (Date.now() - (relooked.get(place) ?? 0) < RELOOK_MS) return false;
    relooked.set(place, Date.now());
    for (const bot of opened.get(place) ?? []) {
      try {
        const seen = await fetchImpl(`${own.origin}/api/bots/${encodeURIComponent(bot)}?messages=0`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(requestMs),
          headers: { accept: "application/json", authorization: `Bearer ${own.token}`, [BACKGROUND_HEADER]: "1" } });
        if (seen.ok) learn(place, await seen.json().catch(() => null)); else await seen.body?.cancel().catch(() => {});
      } catch {
        // Not known, then: the page is told so plainly.
      }
    }
    return threads.get(place)?.has(thread) === true;
  }

  /** Whether the place's own `path` is about a bot open here (a bot's route), one of its conversations, or a file. */
  async function inScope(place: PlaceKey, own: PlaceSession, path: string): Promise<boolean> {
    const bot = botOfPath(path);
    if (bot !== null) return isOpen(place, bot);
    const thread = /^\/api\/threads\/([\w-]+)\//.exec(path)?.[1];
    return thread ? knowsThread(place, own, thread) : path.startsWith("/api/attachments/");
  }

  /** Whether every bot and conversation a body names, in the page's ids, is a bot of the place open here or one of its
   * conversations: a body never names this computer's own, another place's, or another bot of the same place. */
  async function bodyInScope(place: PlaceKey, own: PlaceSession, body: unknown): Promise<boolean> {
    for (const [key, id] of idsNamed(body)) {
      if (placeKeyOf(id) !== place) return false;
      if (BOT_ID_KEYS.has(key) ? !isOpen(place, ownId(id)) : !(await knowsThread(place, own, ownId(id)))) return false;
    }
    return true;
  }

  /** The app's own window, from this server's own page: the only caller anything here answers. */
  const ownWindow = ({ req, auth }: Pick<RouteContext, "req" | "auth">): boolean =>
    auth.kind === "loopback" && auth.trust !== "service" && auth.companionDevice === undefined && ownerToken !== null
      && sameToken(req.headers[OWNER_HEADER], ownerToken) && fromOwnPage(req);

  const refuse = (res: ServerResponse, json: RouteContext["json"], status: number, key: UserErrorKey, code: string, place?: PlaceKey) => {
    const name = place ? names.get(place) : undefined, named = name ? NAMED[key] : undefined;
    return json(res, status, { ...(named ? userError(named, { place: name! }) : userError(key)), code });
  };

  /** My Cloud's answer in this page's terms. Its sleeping, sign-in and limit answers are said as My Cloud's, so this
   * page never takes them for its own server going to sleep, its own sign-in ending or its own bot limit. */
  async function answer(ctx: RouteContext, place: PlaceKey, upstream: Response, bytes = false, idle: () => void = () => {}, botRoute = false): Promise<void> {
    const { res, json } = ctx;
    if (upstream.status === 503 && upstream.headers.get(CLOUD_POWER_HEADER) === "asleep") {
      await upstream.body?.cancel().catch(() => {});
      return refuse(res, json, 503, "serverError.place.asleep", "place_asleep", place);
    }
    if (upstream.status === 401) {
      await upstream.body?.cancel().catch(() => {});
      return refuse(res, json, 502, "serverError.place.signIn", "place_signin", place);
    }
    const type = upstream.headers.get("content-type") ?? "";
    if (bytes) return answerBytes(ctx, place, upstream, idle);
    if (/^application\/json\b/i.test(type) || !upstream.ok) {
      let body: unknown = null;
      try { body = await upstream.json(); } catch { body = null; }
      if (!upstream.ok && !record(body)) return refuse(res, json, upstream.status === 404 ? 404 : 502, "serverError.place.unsupported", "place_unsupported", place);
      if (upstream.ok && botRoute) learn(place, body);
      // A bot's own answer is its settings, memory or skills: a `path` or `url` at its top is its own text, never a file.
      const placed = intoPlace(body, remember(place), place, !botRoute);
      if (!upstream.ok && record(placed)) {
        // A refusal of My Cloud's is passed on in its words, never as one of this server's own kinds.
        const { code: _code, ...said } = placed;
        return json(res, upstream.status === 403 ? 409 : upstream.status, { ...said, code: "place_refused" });
      }
      return json(res, upstream.status, placed);
    }
    return answerBytes(ctx, place, upstream, idle);
  }

  /** A file route's answer, decided by the route and never by what My Cloud says the bytes are: passed on exactly as
   * they came (a JSON file a bot made stays byte for byte its own), with the headers that keep this origin from running
   * them. Only a link a player asked for moves onto the conversation's place route. A refusal (a range past the end,
   * a file no longer there) reaches the page with its own status. */
  async function answerBytes(ctx: RouteContext, place: PlaceKey, upstream: Response, idle: () => void): Promise<void> {
    const { res } = ctx;
    const headers = servedFileHeaders(upstream);
    if (upstream.headers.get("x-openmausbot-media") === "1" && upstream.ok) {
      const said = await upstream.json().catch(() => null) as { url?: unknown; mime?: unknown } | null;
      const placed = record(said) ? intoPlace({ url: said.url, mime: said.mime }, undefined, place) : {};
      const body = Buffer.from(JSON.stringify(placed));
      res.writeHead(upstream.status, { ...headers, "content-type": "application/json", "content-length": String(body.byteLength) });
      res.end(body);
      return;
    }
    res.writeHead(upstream.status, headers);
    if (!upstream.body) { res.end(); return; }
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      idle();
      if (!(await written(res, chunk))) { await upstream.body.cancel().catch(() => {}); return; }
    }
    res.end();
  }

  /** The page's JSON body, once every bot and conversation it names is in scope; REFUSED_BODY once refused. */
  async function bodyOf(ctx: RouteContext, place: PlaceKey, own: PlaceSession): Promise<unknown> {
    const { req, res, json, readBody } = ctx;
    const type = String(req.headers["content-type"] ?? "");
    if (type && !/^application\/json\b/i.test(type)) { req.resume(); refuse(res, json, 415, "serverError.place.unsupported", "place_unsupported", place); return REFUSED_BODY; }
    let parsed: unknown;
    try { parsed = await readBody(req, BODY_MAX); } catch (error) { json(res, (error as { status?: number }).status ?? 400, { error: (error as Error).message }); return REFUSED_BODY; }
    if (!(await bodyInScope(place, own, parsed))) { refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place); return REFUSED_BODY; }
    return parsed;
  }

  /** `made`: a body already checked and sent exactly as it is (null: none), with no query. `how`: the route's answer (place-routes.ts). */
  async function forward(ctx: RouteContext, place: PlaceKey, own: PlaceSession, path: string, made?: string | null, how: PlaceAnswer = "json"): Promise<void> {
    const { req, res, url, method, json } = ctx;
    const botRoute = botOfPath(path) !== null;
    let body: string | undefined = made ?? undefined;
    if (made === undefined && method !== "GET" && method !== "HEAD") {
      const parsed = await bodyOf(ctx, place, own);
      if (parsed === REFUSED_BODY) return;
      body = JSON.stringify(outOfPlace(parsed, recall(place), place, !botRoute));
    }
    const search = new URLSearchParams();
    if (made === undefined) for (const [name, value] of url.searchParams) {
      if (placeKeyOf(value) === place && !isOpen(place, ownId(value)) && !(await knowsThread(place, own, ownId(value)))) return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place);
      search.append(name, placeKeyOf(value) === place ? ownId(value) : value);
    }
    const query = search.size ? `?${search}` : "";
    const stop = new AbortController();
    const gone = () => { if (!res.writableEnded) stop.abort(); };
    res.once("close", gone);
    const bytes = how === "bytes";
    // The wait for My Cloud's answer is bounded; a file's bytes then run as long as they keep moving.
    let timer = setTimeout(() => stop.abort(), requestMs);
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), idleMs); };
    let upstream: Response;
    try {
      upstream = await fetchImpl(`${own.origin}${path}${query}`, {
        method, redirect: "error", cache: "no-store", body,
        signal: stop.signal,
        headers: {
          accept: String(req.headers.accept ?? "application/json"), authorization: `Bearer ${own.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(req.headers[BACKGROUND_HEADER] ? { [BACKGROUND_HEADER]: "1" } : {}),
          ...(typeof req.headers.range === "string" && /^bytes=[\d,-]{1,100}$/.test(req.headers.range) ? { range: req.headers.range } : {}),
        },
      });
    } catch {
      clearTimeout(timer);
      res.off("close", gone);
      if (res.headersSent || res.destroyed) return;
      return refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
    }
    if (bytes) idle();
    spent(place, own, upstream);
    try { await answer(ctx, place, upstream, bytes, idle, botRoute && isOpen(place, botOfPath(path)!)); } catch {
      if (!res.headersSent) refuse(res, json, 502, "serverError.place.offline", "place_offline", place); else res.destroy();
    } finally { clearTimeout(timer); res.off("close", gone); }
  }

  /** The page's upload for a bot of the place open here (placeUploadPath), passed on as it comes and never held whole:
   * the place keeps the file where its bot reads it, under its own limits, and answers with the file's path there, which
   * reaches the page as a name of the page's for it, as any file's does. The bytes run as long as they keep coming; the
   * answer is waited for as any request is. */
  async function uploadBytes(ctx: RouteContext, place: PlaceKey, own: PlaceSession, path: string): Promise<void> {
    const { req, res, json, url } = ctx;
    const type = String(req.headers["content-type"] ?? "");
    if (!/^[\w.+-]+\/[\w.+-]{1,100}$/.test(type)) { req.resume(); return refuse(res, json, 415, "serverError.place.unsupported", "place_unsupported", place); }
    const stop = new AbortController();
    const gone = () => { if (!res.writableEnded) stop.abort(); };
    res.once("close", gone);
    let timer = setTimeout(() => stop.abort(), idleMs);
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), idleMs); };
    const bytes = Readable.from((async function* () { for await (const chunk of req) { idle(); yield chunk as Buffer; } })(), { objectMode: false });
    let upstream: Response;
    // `duplex` is the fetch standard's mark of a body that streams; this TypeScript's RequestInit does not know it, and
    // Node's ReadableStream type is not the DOM's, though fetch takes either at run time.
    const init: RequestInit & { duplex: "half" } = {
      method: "POST", redirect: "error", cache: "no-store", body: Readable.toWeb(bytes) as unknown as NonNullable<RequestInit["body"]>, duplex: "half", signal: stop.signal,
      headers: {
        accept: "application/json", authorization: `Bearer ${own.token}`, "content-type": type,
        ...(req.headers[BACKGROUND_HEADER] ? { [BACKGROUND_HEADER]: "1" } : {}),
      },
    };
    try {
      upstream = await fetchImpl(`${own.origin}${path}${url.search}`, init);
    } catch {
      clearTimeout(timer); res.off("close", gone);
      if (res.headersSent || res.destroyed) return;
      return refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
    }
    spent(place, own, upstream);
    try { await answer(ctx, place, upstream, false, idle); } catch {
      if (!res.headersSent) refuse(res, json, 502, "serverError.place.offline", "place_offline", place); else res.destroy();
    } finally { clearTimeout(timer); res.off("close", gone); }
  }

  /** The models a conversation of the place can be given, for this page's model button: the place's own list of its
   * engines, read as the person and cut here to names (place-models.ts). Never a fresh scan there, and never its query. */
  async function models(ctx: RouteContext, place: PlaceKey, own: PlaceSession): Promise<void> {
    const { req, res, json } = ctx;
    const stop = new AbortController();
    const gone = () => { if (!res.writableEnded) stop.abort(); };
    res.once("close", gone);
    const timer = setTimeout(() => stop.abort(), requestMs);
    try {
      const upstream = await fetchImpl(`${own.origin}/api/instances`, {
        redirect: "error", cache: "no-store", signal: stop.signal,
        headers: { accept: "application/json", authorization: `Bearer ${own.token}`, ...(req.headers[BACKGROUND_HEADER] ? { [BACKGROUND_HEADER]: "1" } : {}) },
      });
      spent(place, own, upstream);
      if (!upstream.ok) return await answer(ctx, place, upstream);
      const listed = placeModels(await upstream.json().catch(() => null));
      return listed ? json(res, 200, listed) : refuse(res, json, 502, "serverError.place.unsupported", "place_unsupported", place);
    } catch {
      if (!res.headersSent && !res.destroyed) refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
    } finally { clearTimeout(timer); res.off("close", gone); }
  }

  /** A read of the place's own `path`, as the person: its JSON body, or REFUSED_BODY once the page was answered. */
  async function readPlace(ctx: RouteContext, place: PlaceKey, own: PlaceSession, path: string): Promise<unknown> {
    const { req, res, json } = ctx;
    const stop = new AbortController();
    const gone = () => { if (!res.writableEnded) stop.abort(); };
    res.once("close", gone);
    const timer = setTimeout(() => stop.abort(), requestMs);
    try {
      const upstream = await fetchImpl(`${own.origin}${path}`, {
        redirect: "error", cache: "no-store", signal: stop.signal,
        headers: { accept: "application/json", authorization: `Bearer ${own.token}`, ...(req.headers[BACKGROUND_HEADER] ? { [BACKGROUND_HEADER]: "1" } : {}) },
      });
      spent(place, own, upstream);
      if (!upstream.ok) { await answer(ctx, place, upstream); return REFUSED_BODY; }
      return await upstream.json().catch(() => null);
    } catch {
      if (!res.headersSent && !res.destroyed) refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
      return REFUSED_BODY;
    } finally { clearTimeout(timer); res.off("close", gone); }
  }

  /** What the panel of a bot open here reads of its place besides the bot (place-catalogs.ts), and that bot's routines. */
  async function catalog(ctx: RouteContext, asked: PlaceCatalog, own: PlaceSession): Promise<void> {
    const { req, res, url, method, json } = ctx, { place } = asked;
    const unsupported = () => { req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place); };
    const cut = async (path: string, shape: (body: unknown) => unknown) => {
      const body = await readPlace(ctx, place, own, path);
      if (body === REFUSED_BODY) return;
      const shown = shape(body);
      return shown ? json(res, 200, intoPlace(shown, remember(place), place, false)) : refuse(res, json, 502, "serverError.place.unsupported", "place_unsupported", place);
    };
    if (!opened.get(place)?.size) return unsupported();
    if (asked.name === "skill") return method === "GET" ? cut(`/api/skills-library/${asked.skill}`, librarySkill) : unsupported();
    if (asked.name === "connected-apps") return method === "GET" ? cut("/api/connectors/connected", connectedApps) : unsupported();
    if (asked.name === "routines") {
      if (method === "GET") {
        const named = url.searchParams.get("bot") ?? "", bot = placeKeyOf(named) === place ? ownId(named) : "";
        if (!isOpen(place, bot)) return unsupported();
        const since = /^\d{1,15}$/.test(url.searchParams.get("since") ?? "") ? `?since=${url.searchParams.get("since")}` : "";
        return cut(`/api/routines${since}`, (body) => routinesOf(body, bot));
      }
      if (method !== "POST") return unsupported();
      const parsed = await bodyOf(ctx, place, own);
      if (parsed === REFUSED_BODY) return;
      if (!record(parsed) || typeof parsed.botId !== "string" || (parsed.groupId ?? null) !== null) return unsupported();
      return forward(ctx, place, own, "/api/routines", JSON.stringify(outOfPlace(parsed, recall(place), place, false)));
    }
    // A routine is changed, run or removed only once the place's own list says it is one of a bot open here.
    if (asked.run ? method !== "POST" : method !== "PATCH" && method !== "DELETE") return unsupported();
    const listed = await readPlace(ctx, place, own, "/api/routines");
    if (listed === REFUSED_BODY) { req.resume(); return; }
    const bot = routineBot(listed, asked.routine);
    if (bot === null || !isOpen(place, bot)) return unsupported();
    const path = `/api/routines/${asked.routine}${asked.run ? "/run" : ""}`;
    if (method === "DELETE") { req.resume(); return forward(ctx, place, own, path, null); }
    const parsed = await bodyOf(ctx, place, own);
    if (parsed === REFUSED_BODY) return;
    if (!record(parsed) || (parsed.groupId ?? null) !== null) return unsupported();
    return forward(ctx, place, own, path, JSON.stringify(outOfPlace(parsed, recall(place), place, false)));
  }

  /** A new bot on a server of the person's own, made there by its own `POST /api/bots`. */
  async function create(ctx: RouteContext, place: PlaceKey, own: PlaceSession): Promise<void> {
    const { req, res, json, readBody } = ctx;
    const type = String(req.headers["content-type"] ?? "");
    if (type && !/^application\/json\b/i.test(type)) { req.resume(); return refuse(res, json, 415, "serverError.place.unsupported", "place_unsupported", place); }
    let asked: unknown;
    try { asked = await readBody(req, BODY_MAX); } catch (error) { return json(res, (error as { status?: number }).status ?? 400, { error: (error as Error).message }); }
    if (!newBotAsked(asked)) return refuse(res, json, 400, "serverError.place.unsupported", "place_unsupported", place);
    return forward(ctx, place, own, "/api/bots", JSON.stringify(asked));
  }

  /** The bot's live stream: My Cloud's own stream, opened as the person, cut to this bot's frames and passed on frame by
   * frame as each arrives. It lives exactly as long as the page's connection: closing either closes the other. */
  async function stream(ctx: RouteContext, place: PlaceKey, own: PlaceSession): Promise<void> {
    const { req, res, url, json } = ctx;
    const named = url.searchParams.get("bot");
    const bot = named && placeKeyOf(named) === place ? ownId(named) : "";
    if (!OWN_ID.test(bot)) return json(res, 400, { error: "name the bot" });
    const stop = new AbortController();
    const open = streams.get(place) ?? new Set<AbortController>();
    streams.set(place, open.add(stop));
    stop.signal.addEventListener("abort", () => { open.delete(stop); if (!res.writableEnded) res.end(); }, { once: true });
    res.on("close", () => stop.abort());
    // Neither the read nor the stream is the person using My Cloud: a page left open never keeps it awake, and one that
    // fell asleep answers so rather than being counted as a visit (the person's own sends and clicks wake it).
    const headers = { authorization: `Bearer ${own.token}`, [BACKGROUND_HEADER]: "1" };
    if (!isOpen(place, bot)) return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place);
    const threads = new Set<string>();
    // The conversations the bot has now, so the frames of each are known before the stream's first word about the bot.
    let seed: Response;
    try {
      seed = await fetchImpl(`${own.origin}/api/bots/${encodeURIComponent(bot)}?messages=0`, { redirect: "error", cache: "no-store", signal: AbortSignal.any([stop.signal, AbortSignal.timeout(REQUEST_MS)]), headers: { ...headers, accept: "application/json" } });
    } catch {
      return stop.signal.aborted ? undefined : refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
    }
    if (!seed.ok) { const refused = answer(ctx, place, seed); spent(place, own, seed); return refused; }
    const seeded = await seed.json().catch(() => null) as { bot?: Record<string, unknown> } | null;
    if (!record(seeded?.bot)) return refuse(res, json, 502, "serverError.place.unsupported", "place_unsupported", place);
    learnThreads(seeded.bot, threads);
    learn(place, seeded);
    const since = url.searchParams.get("since") ?? (typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null);
    const query = new URLSearchParams({ window: "1", frames: "thread", replay: "merged", screens: "off", ...(since ? { since } : {}) });
    let upstream: Response;
    try {
      upstream = await fetchImpl(`${own.origin}/api/events?${query}`, { redirect: "error", cache: "no-store", signal: stop.signal, headers: { ...headers, accept: "text/event-stream" } });
    } catch {
      return stop.signal.aborted ? undefined : refuse(res, json, 502, "serverError.place.offline", "place_offline", place);
    }
    if (!upstream.ok || !upstream.body || !/^text\/event-stream\b/i.test(upstream.headers.get("content-type") ?? "")) {
      if (!upstream.ok) { const refused = answer(ctx, place, upstream); spent(place, own, upstream); return refused; }
      await upstream.body?.cancel().catch(() => {});
      return refuse(res, json, 502, "serverError.place.unsupported", "place_unsupported", place);
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    res.flushHeaders();
    req.socket.setTimeout(0);
    // Not awaited: the request is answered, and the stream runs on until either side closes it.
    void (async () => {
      try {
        await relayFrames(sseEvents(upstream.body!), { bot, threads, signal: stop.signal, remember: remember(place), write: (chunk) => written(res, chunk) }, place);
      } catch {
        // The end of either side ends the stream; the page reconnects.
      } finally {
        stop.abort();
        if (!res.writableEnded) res.end();
      }
    })();
  }

  const route: RouteHandler = async (ctx) => {
    const { path, method, res, json } = ctx;
    const events = placeOfEventsPath(path);
    const listing = events ? null : placeOfModelsPath(path);
    const making = events || listing ? null : placeOfBotsPath(path);
    const asked = events || listing || making ? null : placeCatalogOf(path);
    const upload = events || listing || making || asked ? null : placeOfUploadPath(path);
    const placed = events || listing || making || asked || upload ? null : placedRequest(path);
    if (!events && !listing && !making && !asked && !upload && placed === null) return PASS;
    if (placed === "") { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported"); }
    if (!ownWindow(ctx)) { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported"); }
    const place = events ?? listing ?? making ?? asked?.place ?? upload?.place ?? placed!.place;
    // A new bot is made only on a server of the person's own; My Cloud makes its own on its own page.
    if (making === CLOUD_PLACE) { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported"); }
    const session = sessions.get(place);
    // My Cloud without a session is one main has not opened yet. A server's key without one is no place this server
    // knows: main never said it is the person's own.
    if (!session && place !== CLOUD_PLACE) { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place); }
    if (!session) { ctx.req.resume(); return refuse(res, json, 503, "serverError.place.offline", "place_closed"); }
    if (events) return method === "GET" ? stream(ctx, place, session) : json(res, 405, { error: "Use GET." });
    if (listing) { if (method !== "GET") ctx.req.resume(); return method === "GET" ? models(ctx, place, session) : json(res, 405, { error: "Use GET." }); }
    if (making) { if (method !== "POST") ctx.req.resume(); return method === "POST" ? create(ctx, place, session) : json(res, 405, { error: "Use POST." }); }
    if (upload) {
      if (method !== "POST") { ctx.req.resume(); return json(res, 405, { error: "Use POST." }); }
      // An upload is for a bot of the place open here; with none, nothing is asked of the place.
      if (!opened.get(place)?.size) { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place); }
      return uploadBytes(ctx, place, session, `/api/${upload.kind}`);
    }
    if (asked) return catalog(ctx, asked, session);
    const allowed = placeRoute(method, placed!.path, ctx.url.searchParams);
    if (!allowed || !(await inScope(place, session, placed!.path))) { ctx.req.resume(); return refuse(res, json, 404, "serverError.place.unsupported", "place_unsupported", place); }
    return forward(ctx, place, session, placed!.path, undefined, allowed.answer);
  };

  return {
    route,
    /** Main's alone to call (the private port). False, and nothing kept, for anything that is not a place's key. */
    setSession(next: PlaceSession | null, place: unknown = CLOUD_PLACE): boolean {
      if (!isPlaceKey(place)) return false;
      const session = sessions.get(place);
      if (session && (next?.token !== session.token || next?.origin !== session.origin)) for (const stop of streams.get(place) ?? []) stop.abort();
      if (next?.name) names.set(place, next.name);
      if (next) sessions.set(place, next);
      else { sessions.delete(place); forget(place); }
      return true;
    },
    /** Main's alone to call (the private port), for a bot it listed itself and the person opened here: `bot` is its own
     * id at that place. Only such bots, their conversations and their files are forwarded. */
    openBot(place: unknown, bot: unknown): boolean {
      if (!isPlaceKey(place) || typeof bot !== "string" || !OWN_ID.test(bot)) return false;
      if (opened.get(place)?.has(bot)) return true;
      // The page holds one bot of a place open at a time: the one before it, and its conversations, go.
      opened.set(place, new Set([bot]));
      threads.delete(place);
      relooked.delete(place);
      return true;
    },
    setOwnerToken(token: string | null) { ownerToken = typeof token === "string" && token ? token : null; },
    hasSession: (place: PlaceKey = CLOUD_PLACE) => sessions.has(place),
  };
}

export type PlaceProxy = ReturnType<typeof createPlaceProxy>;

/** This server's one proxy, and main's private port feeding it: the session, and the app's capability as main sends it
 * at start (the same message request-auth.ts is given it by). Plain Node, with no port, leaves it with neither. */
export const placeProxy: PlaceProxy = createPlaceProxy();
type Port = { on(event: "message", listener: (event: { data?: unknown }) => void): void };
export function listenPlacePort(port: Port | undefined, proxy: PlaceProxy = placeProxy): void {
  port?.on("message", (event) => {
    const message = event.data;
    const session = parsePlaceSession(message);
    if (session !== undefined) { proxy.setSession(session, (message as { place: unknown }).place); return; }
    if (record(message) && message.type === "openmausbot:place-bot") { proxy.openBot(message.place, message.bot); return; }
    if (record(message) && message.type === "openmausbot:desktop-mutation-token" && typeof message.token === "string") proxy.setOwnerToken(message.token);
  });
}
listenPlacePort(desktopParent);

export const placeProxyRoutes: RouteHandler = (ctx) => placeProxy.route(ctx);

