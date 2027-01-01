// Moving one bot from one of the person's own places to another ("Move to Mac mini", and back to this computer from a
// server or from My Cloud), run by this app's main process: the only actor with a proven sign-in at each place. The send a move uses (cloud-send.mjs) carries the bot; the phases
// and their journal are team-move.mjs's (copy, freeze, final, check, switch, done), so a move goes on after the app quits.
//
// Each end is a place: `{ key, id, name, environmentId, read(route, init), session(), via(through) }`. `id` is what the
// other end calls it in a hold (`computer-<installation>`, `place-s<8 hex>`); `session()` is its owner's session, proved
// again for each run; `via(through)` is the same place with every request passed through `through`.
//
// What is different from a move to My Cloud:
//   - Only the bot goes: its settings, skills, memory, files, chats, routines, webhooks and what it watches. Nothing of the person's is
//     read here or written there: no login, saved secret, key, 1Password token, connected app, profile or what bots
//     learned about them. An app event stays too: it needs a connected app, and carrying one would stop it here.
//     What it watches of an app that is not connected there says so once, and is off.
//   - The copy at the destination is made held (hidden, no turns) from its first write, and is live only by the switch.
//   - A bot too big to carry is refused before anything is copied.
//   - The Git project it works in goes along when the person agreed to it (move-code.mjs): carried while the bot is held,
//     and put in its place at the destination, where the copy is held too, just before the switch. Coming back to this
//     computer it is placed just after it, as that may change the person's own folder: a move that ends before its switch
//     leaves that as it was.
//   - The person can cancel until the switch: the decision is kept in the journal, every request of the move reads it
//     first, and the request under way is aborted.
//
// A bot leaving a place that is not this computer (`from.key` in its journal entry: coming here, or carried by this
// computer from one such place to another) leaves a place whose hold lapses, as this computer may sleep half-way
// (server/bot-moves.ts). So that place is held with `lapse`, the hold is asked for again before every step that relies
// on it, and at the switch that place switches first: a hold that lapsed is refused there and the move starts again from
// the copy, so what the bot did meanwhile is never lost and it is never live in two places. Everything read of that place
// is read over its owner's session, proved again for each run.
//
// Known open risk: between the place it leaves switching and the place it goes to making it live (two requests, back to
// back), the bot is live nowhere. A computer that sleeps in between leaves it so until it wakes and finishes; nothing can
// lapse back from there without risking two live copies. The place it goes to is proved reachable and still holding the
// copy for this move just before the switch, so only that one gap is left.
//
// Carried from one place to another (neither is this computer), the bot passes through this app's memory only: nothing of
// it is written here but the send's record of what went, which is deleted once the move is over.
//
// Security: `only` below is the whole of what a move may write at the destination; any other write is refused here, before
// it is sent, whatever the send asked for.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { createCloudSend } from "./cloud-send.mjs";
import { codeLine, createCodeCarrier, stuckCode } from "./move-code.mjs";
import { folderName, shownFolder } from "./move-lending.mjs";
import { createTeamMove, NOTHING_TO_MOVE, ownHold, parseTeamMoves } from "./team-move.mjs";
import nativeText from "./native-text.cjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/gu, " ").slice(0, 300) : null);
const ID = /^[\w-]{1,128}$/u;
const GB = 1024 ** 3;

/** The most of one bot a move carries: its files, its chats' attachments and its memory together, and its files by count. */
export const PLACE_MOVE_LIMITS = Object.freeze({ bytes: 5 * GB, files: 50_000 });
/** Room the destination keeps free beyond what arrives. */
export const FREE_MARGIN_BYTES = 256 * 1024 * 1024;
/** A destination this app can't name yet (it has not proved it is the person's since the app started) is looked for again. */
export const PLACE_WAIT_MS = 15_000;
/** How often a request under way looks whether the person cancelled. */
const CANCEL_LOOK_MS = 1_000;
/** The send keeps what went under one name: the file itself is the pair's (`pairFile`). */
const PAIR = "http://place-move";
/** This computer's key as a place of a move; any other key is a server of the person's own, or `cloud`. */
const COMPUTER = "computer";
/** A lapsing hold (server/bot-moves.ts HOLD_LAPSE_MS, 30 minutes) is asked for again this often while a step runs. */
export const HOLD_RENEW_MS = 5 * 60_000;
/** What each place calls the steps of a move: My Cloud keeps the words it had before a server took one bot. */
const WORDS = Object.freeze({ moving: "place-moving", returning: "place-returning", moved: "place-moved", arrived: "place-arrived" });
const CLOUD_WORDS = Object.freeze({ moving: "moving", returning: "returning", moved: "moved", arrived: "arrived" });
/** My Cloud keeps its older words with this computer; with a server at the other end only the newer ones name it. */
const wordsAt = (key, other) => (key === "cloud" && other === COMPUTER ? CLOUD_WORDS : WORDS);
const ENVIRONMENT = "/.well-known/openmausbot/environment";
const CARRIED = new Set(["bot", "skill", "routine", "webhook", "imported-skill", "library-skill", "app-watch"]);
/** What the hold of a bot names; what the bot watches is switched on by its arrival (server/bot-moves.ts), as an older place takes no key it does not know. */
const AUTOMATION = /^(?:routine|webhook):[\w-]{1,128}$/u;

/** The send-state file of one pair of places: by both identities, never by an address (a tunnel's port is used again). */
export const pairFile = (fromEnvironmentId, toEnvironmentId) => `place-move-${fromEnvironmentId}-${toEnvironmentId}.json`.toLowerCase();

/** Why a move does not start, or stops for good, each by its line. */
export const PLACE_MOVE_REFUSALS = Object.freeze({
  gone: "native.placeMove.refused.gone",
  default: "native.placeMove.refused.default",
  chief: "native.placeMove.refused.chief",
  elsewhere: "native.placeMove.refused.elsewhere",
  alreadyThere: "native.placeMove.refused.alreadyThere",
  shared: "native.placeMove.refused.shared",
  sharedHere: "native.placeMove.refused.sharedHere",
  update: "native.placeMove.refused.update",
  changed: "native.placeMove.refused.changed",
  tooBig: "native.placeMove.refused.tooBig",
  tooManyFiles: "native.placeMove.refused.tooManyFiles",
  overCap: "native.placeMove.refused.overCap",
  leaving: "native.placeMove.refused.leaving",
  noRoom: "native.placeMove.refused.noRoom",
  noRoomHere: "native.placeMove.refused.noRoomHere",
  alreadyThereHere: "native.placeMove.refused.alreadyThereHere",
  elsewhereHere: "native.placeMove.refused.elsewhereHere",
  goneThere: "native.placeMove.back.gone",
  defaultThere: "native.placeMove.back.default",
  sharedThere: "native.placeMove.back.shared",
  updateCloud: "native.placeMove.back.updateCloud",
  cloudServers: "native.placeMove.relay.cloud",
  notThere: "native.placeMove.relay.notThere",
  liveThere: "native.placeMove.relay.liveThere",
  unchecked: "native.placeMove.relay.unchecked",
  code: "native.moveCode.refused",
  codeChanged: "native.moveCode.changed",
});

/** A place's own word that it moves one bot. A computer has to say 2: before that, another computer's hold on its bots
 * never lapsed, and its own app's move could take the same bot. */
export const movesOneBot = (capabilities) => Number(capabilities?.botMove) >= (capabilities?.selfUpdate === "desktop-managed" ? 2 : 1);

const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const cancelledError = () => coded("cancelled", "The move was cancelled.", { cancelled: true });

async function answer(response) {
  const text = await response.text();
  try { return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null }; }
  catch { return { ok: response.ok, status: response.status, body: null }; }
}
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/**
 * The gate every request of one move goes through: it reads the person's decision first, and aborts the request under
 * way once they cancel. An aborted request fails as a cancel, never as a network error a send would ask again.
 * @param {{ cancelled(): boolean, lookMs?: number }} deps `cancelled`: read from the journal, each time.
 */
export function createGate({ cancelled, lookMs = CANCEL_LOOK_MS }) {
  const flying = new Set();
  const through = async (work) => {
    if (cancelled()) throw cancelledError();
    const control = new AbortController();
    flying.add(control);
    const look = setInterval(() => { if (cancelled()) control.abort(); }, lookMs);
    look.unref?.();
    try { return await work(control.signal); }
    catch (error) {
      if (control.signal.aborted || cancelled()) throw cancelledError();
      throw error;
    } finally { clearInterval(look); flying.delete(control); }
  };
  return {
    through,
    abort() { for (const control of flying) control.abort(); },
    assert() { if (cancelled()) throw cancelledError(); },
    /** A wait between tries that ends at once when the person cancels. */
    sleep: (ms) => new Promise((resolve, reject) => {
      const end = setTimeout(() => { clearInterval(look); resolve(); }, ms);
      const look = setInterval(() => { if (cancelled()) { clearTimeout(end); clearInterval(look); reject(cancelledError()); } }, Math.min(lookMs, 250));
      look.unref?.();
    }),
  };
}

/** `signal` and the request's own, as one. */
export const bothSignals = (signal, own) => (own ? AbortSignal.any([own, signal]) : signal);

/**
 * The source as the send reads it, kept to the bot: what is the person's is answered as none, and nothing is ever
 * changed there.
 */
export function botOnlyRead(place) {
  return async (route, init) => {
    if ((init?.method ?? "GET") !== "GET") throw coded("bot_only", "A move changes nothing where the bot comes from.");
    const path = route.split("?")[0];
    if (path === "/api/connectors/connected") return json({ services: {} });
    if (path === "/api/cloud-send/memory" && !/[?&]bot=[\w-]+/u.test(route)) return json({ v: 1, about: { learned: [], removed: [] }, teams: [] });
    const response = await place.read(route, init);
    if (!response.ok) return response;
    if (path === "/api/cloud-connections") {
      const body = await response.json().catch(() => null);
      return json({ ...(record(body) ? body : {}), connections: [], engines: [], commands: [] });
    }
    if (path === "/api/cloud-send" || path === "/api/cloud-send/manifest") {
      const body = await response.json().catch(() => null);
      if (!record(body)) return json(body);
      const kept = { ...body, items: list(body.items).filter((item) => CARRIED.has(item?.kind)) };
      if (path === "/api/cloud-send/manifest") Object.assign(kept, { learned: [], forgotten: [], teams: [], connections: [], automations: list(body.automations).filter((entry) => AUTOMATION.test(entry?.key ?? "")) });
      return json(kept);
    }
    return response;
  };
}

/** What one request of a move may write at the destination: null, or why not. */
export function botOnlyRefusal(botId, method, route, body) {
  if (method === "GET") return null;
  const [path, query = ""] = route.split("?");
  const bot = `/api/bots/${botId}`;
  const no = `${method} ${path}`;
  if (method === "POST" && path === "/api/bots") return record(body) && body.id === botId ? null : no;
  if (method === "PATCH" && path === bot) return null;
  if (method === "POST" && path === `${bot}/skill-template`) return null;
  if ((method === "PATCH" || method === "DELETE") && path.startsWith(`${bot}/skills/`) && /^[a-z0-9-]{1,64}$/u.test(path.slice(`${bot}/skills/`.length))) return null;
  if (method === "POST" && path === "/api/attachments") return null;
  if (method === "PUT" && path === "/api/cloud-send/kind") {
    const key = record(body) && typeof body.key === "string" ? body.key : "";
    return key === `bot:${botId}` || key === `app-watch:${botId}` || /^(?:routine|webhook|imported-skill|library-skill):/u.test(key) ? null : no;
  }
  if (method === "POST" && path === "/api/cloud-send/memory") {
    if (!record(body)) return no;
    if (body.bot !== undefined) return body.bot === botId ? null : no;
    const empty = !list(body.about?.learned).length && !list(body.about?.removed).length && !list(body.teams).length;
    return empty ? null : no;
  }
  if (method === "POST" && path === "/api/cloud-send/files") return new URLSearchParams(query).get("path")?.split("/")[1] === botId ? null : no;
  if (method === "POST" && /^\/api\/cloud-send\/chats(?:\/(?:attachments|owner|settings|verify|attachment\/[A-Za-z0-9-]{1,80}\.[A-Za-z0-9]{1,10}))?$/u.test(path)) return null;
  return no;
}

/** The destination's session as the send writes through it: kept to the bot, and the bot made there is made held. */
export function botOnlySession(session, { botId, from, log = () => {} }) {
  const guard = (method, route, body) => {
    const refused = botOnlyRefusal(botId, method, route, body);
    if (!refused) return;
    log(`place move: not sent, only the bot moves (${refused})`);
    throw coded("bot_only", "Only the bot moves: this was not sent.", { final: true });
  };
  // Security: only these three reach the destination; a raw request would pass the guard by.
  return {
    call(method, route, body, options) {
      guard(method, route, body);
      const held = method === "POST" && route === "/api/bots" ? { ...body, arriving: { team: { id: from.id, name: from.name } } } : body;
      return session.call(method, route, held, options);
    },
    upload(route, bytes, type) { guard("POST", route, null); return session.upload(route, bytes, type); },
    close: async () => {},
  };
}

/** One thing opened once, when first used. */
function lazy(open) {
  let opened = null;
  return { get: () => (opened ??= open()), used: () => opened !== null };
}

/**
 * @param {{
 *   from(): any | null,
 *   to(key: string): any | null,
 *   forgotten?(key: string): boolean,
 *   journal: { read(): unknown, write(value: unknown): void },
 *   sendState(file: string): { read(): unknown, write(value: unknown): void },
 *   before?(key: string, botId: string): Promise<unknown>,
 *   onChange?(): void,
 *   limits?: { bytes: number, files: number },
 *   lookMs?: number,
 *   renewMs?: number,
 *   now?(): number,
 *   timers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   patience?: object,
 *   createSend?: typeof createCloudSend,
 *   log?(line: string): void,
 *   t?(key: string, params?: Record<string, string | number>): string,
 * }} deps `from()`: this computer as a place, once its own server said who it is. `to(key)`: the other place with that
 * key (a server of the person's own, or `cloud`), once this app has proved it is the person's own; null while it has
 * not, or can't reach it. `forgotten(key)`: the person removed that place from this app. `sendState(file)`: where one
 * pair's send keeps what went (`pairFile`). `before(key, botId)`: done before the place with that key is asked for the
 * bot. It throws to be tried again; "taken" refuses the move, as the copy of the bot there is not one to write over.
 */
export function createPlaceMove({ from, to, forgotten = () => false, journal, sendState, before = async () => {}, onChange = () => {}, limits = PLACE_MOVE_LIMITS, lookMs, renewMs = HOLD_RENEW_MS, now = Date.now, timers, patience, createSend = createCloudSend,
  log = () => {}, t = nativeText.englishText.t }) {
  const moves = () => parseTeamMoves(journal.read()).moves;
  const moveOf = (botId) => moves().find((entry) => entry.bot.id === botId) ?? null;
  /** One change to a move, read and written in one go: nothing else of this process runs in between. */
  const note = (botId, change) => {
    const kept = parseTeamMoves(journal.read());
    const at = kept.moves.findIndex((entry) => entry.bot.id === botId);
    if (at < 0) return null;
    const next = typeof change === "function" ? change(kept.moves[at]) : { ...kept.moves[at], ...change };
    if (!next) return null;
    kept.moves[at] = next;
    journal.write(kept);
    return next;
  };
  const gates = new Map();
  const progress = new Map();
  const gateOf = (botId) => {
    let gate = gates.get(botId);
    if (!gate) gates.set(botId, gate = createGate({ cancelled: () => moveOf(botId)?.cancelled === true, ...(lookMs ? { lookMs } : {}) }));
    return gate;
  };
  const resolve = (key) => (key === COMPUTER ? from() : to(key));
  /** Where the bot leaves: this computer, unless the move says another place. */
  const sourceKey = (move) => (typeof move.from?.key === "string" ? move.from.key : COMPUTER);
  /** The bot leaves a place that is not this computer: its hold there lapses, and that place switches first. */
  const leavesFar = (move) => sourceKey(move) !== COMPUTER;
  /** The bot comes to this computer: a sentence about it says "this computer". */
  const comesHere = (move) => move.to?.key === COMPUTER;
  /** The ends of the move that are not this computer. */
  const farKeys = (move) => [sourceKey(move), move.to?.key].filter((key) => typeof key === "string" && key !== COMPUTER);
  const words = (move) => ({ bot: move.bot.name, place: move.team.name, from: move.from.name });
  /** The same, said of one end: the one that can be out of reach, signed out or out of date. */
  const wordsOf = (move, key) => ({ ...words(move), place: key === sourceKey(move) ? move.from.name : move.team.name });
  /** Said of the far end when nothing says which: the place the bot leaves, unless that is this computer. */
  const farWords = (move) => wordsOf(move, leavesFar(move) ? sourceKey(move) : move.to.key);
  const refuse = (code, params, extra = {}) => coded(code, t(PLACE_MOVE_REFUSALS[code], params), { final: true, refusal: { code, params }, ...extra });

  function open(move) {
    const botId = move.bot.id, names = words(move), gate = gateOf(botId);
    const origin = move.from, fromKey = sourceKey(move), toKey = move.to.key, route = `/api/bot-moves/${botId}`;
    /** The two holds this move takes, to let go of them alone. */
    const hold = `${route}?${ownHold(move.team.id, "moving")}`, lineHold = `${route}?${ownHold(origin.id, "returning")}`;
    const far = leavesFar(move), arrivesHere = comesHere(move), carried = far && !arrivesHere;
    const said = { leaving: wordsAt(fromKey, toKey), arriving: wordsAt(toKey, fromKey) };
    const at = (key) => wordsOf(move, key);
    const noAnswer = (key, status) => (key === COMPUTER ? Object.assign(new Error(t("native.home.localNoAnswer")), { status: status ?? 503 })
      : coded("unreachable", t("native.placeMove.unreachable", at(key)), { place: at(key).place, ...(status ? { status } : {}) }));
    const mine = () => {
      const place = resolve(fromKey);
      if (!place) throw noAnswer(fromKey);
      if (place.id !== origin.id || (origin.environmentId && place.environmentId !== origin.environmentId)) throw refuse("changed", at(fromKey));
      return place;
    };
    const found = () => {
      const place = resolve(toKey);
      if (!place) throw noAnswer(toKey);
      if (place.environmentId !== move.to.environmentId) throw refuse("changed", at(toKey));
      return place;
    };
    /** A place's owner session; a sign-in that fails names the place it failed at. */
    const sessionOf = async (place) => {
      try { return await place.session(); } catch (error) { throw Object.assign(error ?? new Error("No answer."), { place: place.name }); }
    };
    const target = () => found().via(gate.through);
    const here = lazy(() => sessionOf(mine().via(gate.through)));
    const there = lazy(() => sessionOf(target()));
    // Security: a place that is not this computer is read only over its owner's session, which proves again for this run
    // that it is the same server and the person's own before anything of it is read.
    const source = { read: far ? async (path, init) => (await here.get()).fetch(path, init) : (path, init) => mine().via(gate.through).read(path, init) };
    const call = async (side, method, path, body, options) => (await side.get()).call(method, path, body, options);
    let token = null;
    const scope = async () => {
      if (token) return token;
      const asked = await call(here, "POST", "/api/cloud-send/scope", { v: 1, bots: [botId] });
      if (!asked.ok || typeof asked.body?.scope !== "string") throw noAnswer(fromKey, asked.status);
      return (token = asked.body.scope);
    };
    const code = typeof move.project?.id === "string" ? createCodeCarrier({ botId, id: move.project.id, source: here.get, target: there.get, sleep: gate.sleep, log, t, called: (folder) => (fromKey === COMPUTER ? shownFolder(folder, homedir()) : folderName(folder)),
      kept: { read: () => moveOf(botId)?.project, write: (change) => { note(botId, (now) => ({ ...now, project: { ...now.project, ...change } })); } },
      refuse: (look) => (look.now ? refuse("codeChanged", { bot: move.bot.name, reason: look.now.join(" ") }) : refuse("code", { bot: move.bot.name, reason: codeLine({ goes: false, ...look }, { folder: look.folder ?? move.project.folder, from: fromKey === COMPUTER ? null : origin.name, place: arrivesHere ? null : move.team.name }, t) })) }) : null;
    const pairStore = () => sendState(pairFile(carried ? origin.environmentId : mine().environmentId, move.to.environmentId));
    const send = lazy(() => createSend({
      local: botOnlyRead(source),
      cloud: {
        origin: () => PAIR,
        asleep: () => false,
        read: (path) => target().read(path),
        open: async () => botOnlySession(await there.get(), { botId, from: origin, log }),
      },
      handoff: () => Promise.reject(coded("bot_only", "Nothing of yours but the bot moves.")),
      store: pairStore(),
      sleep: gate.sleep,
      ...(patience ? { patience } : {}),
      onChange: (snapshot) => {
        const at = snapshot?.running?.progress ?? null;
        const before = progress.get(botId);
        if (at?.done === before?.done && at?.total === before?.total) return;
        if (at) progress.set(botId, at); else progress.delete(botId);
        onChange();
      },
      t,
    }));
    /** One step of the move: a cancel stays one, a refusal keeps its own words, anything else is said plainly with what
     * was answered kept beside it. */
    const step = async (work) => {
      try {
        gate.assert();
        const done = await work();
        gate.assert();
        return done;
      } catch (error) {
        if (error?.cancelled || moveOf(botId)?.cancelled) throw cancelledError();
        if (error?.refusal) { note(botId, { code: error.refusal.code, params: error.refusal.params, detail: sentence(error.detail) ?? undefined }); throw error; }
        const code = error?.code === "unreachable" || error?.code === "signed_out" ? error.code : "failed";
        const params = code !== "failed" && typeof error?.place === "string" ? { place: error.place } : undefined;
        note(botId, { code, params, detail: sentence(error?.message) ?? "No answer." });
        throw Object.assign(new Error(failedLine(code, move, params)), { ...(error?.final ? { final: true } : {}), ...(error?.restart ? { restart: true } : {}) });
      }
    };

    /** One end says it moves one bot. `other`: the other end, as this one names it. */
    async function movesBots(key, described, side, other) {
      const can = described?.capabilities ?? {};
      const otherKey = key === fromKey ? toKey : fromKey;
      if (key === "cloud") {
        if (otherKey === COMPUTER) { if (!(Number(can.moveBack) >= 1)) throw refuse("updateCloud", at(key)); return; }
        // A Cloud that does not say it takes part in a move with a server is on an older release, or someone else can
        // sign in to it; it is asked nothing more.
        if (!movesOneBot(can)) throw refuse("cloudServers", at(otherKey));
        return;
      }
      if (movesOneBot(can)) return;
      if (key === COMPUTER) throw refuse("sharedHere", names);
      // Someone else can sign in there, or it is on a release from before a server took one bot: a server that knows
      // the move's words says which, and begins nothing while it is shared.
      const asked = await call(side, "POST", route, { v: 1, state: "place-returning", team: other });
      throw refuse(asked.status === 409 && asked.body?.shared === true ? (key === fromKey ? "sharedThere" : "shared") : "update", at(key));
    }

    /** Both places say they move one bot, and are the places the move began with: asked before the first hold, and again
     * just before the switch. Carried between two other places, this computer must take part in moves too: its own line
     * for the bot is pointed at where the bot lives after it. */
    async function bothMoveBots() {
      const self = carried ? resolve(COMPUTER) : null;
      if (carried && !self) throw noAnswer(COMPUTER);
      const [leaving, arriving, mineToo] = await Promise.all([source.read(ENVIRONMENT).then(answer), target().read(ENVIRONMENT).then(answer), self ? Promise.resolve(self.read(ENVIRONMENT)).then(answer) : null]);
      if (!leaving.ok) throw noAnswer(fromKey, leaving.status);
      if (!arriving.ok) throw noAnswer(toKey, arriving.status);
      if (arriving.body?.environmentId !== move.to.environmentId) throw refuse("changed", at(toKey));
      if (origin.environmentId && leaving.body?.environmentId !== origin.environmentId) throw refuse("changed", at(fromKey));
      if (mineToo && !(mineToo.ok && movesOneBot(mineToo.body?.capabilities))) throw mineToo.ok ? refuse("sharedHere", names) : noAnswer(COMPUTER, mineToo.status);
      await movesBots(fromKey, leaving.body, here, team);
      await movesBots(toKey, arriving.body, there, { id: origin.id, name: origin.name });
    }

    /** The bot as the place it is in has it now: still there, one that moves alone, and not on its way anywhere else. */
    async function movable() {
      const listed = await call(here, "GET", "/api/bots?messages=0");
      if (!listed.ok) throw noAnswer(fromKey, listed.status);
      const bot = list(listed.body?.bots).find((entry) => entry?.id === botId);
      if (!bot) throw refuse(far ? "goneThere" : "gone", names);
      if (bot.defaultBot) throw refuse(far ? "defaultThere" : "default", names);
      if (bot.chiefOfStaff) throw refuse("chief", names);
      // Security: a line that says where the bot lives is not the bot. A move from it would carry an old copy and make it
      // live a second time where it goes.
      if (bot.movedTo?.state === "moved") throw refuse("notThere", { ...names, other: sentence(bot.movedTo.team?.name) ?? "" });
      if (bot.movedTo && bot.movedTo.team?.id !== move.team.id) throw refuse("elsewhere", { ...names, other: sentence(bot.movedTo.team?.name) ?? "" });
      // Its own app moves it away already, and may have copied it there: only one move takes the bot.
      const away = far && fromKey !== "cloud" ? sentence((await call(here, "GET", route)).body?.leaving) : null;
      if (away) throw refuse("elsewhere", { ...names, other: away });
      return bot;
    }

    /** Refused before anything is held or copied: a bot the list of what goes along leaves out would never be made there. */
    async function goesAlong() {
      const listed = await source.read(`/api/cloud-send?move=1&scope=${await scope()}`).then(answer);
      if (!listed.ok) throw noAnswer(fromKey, listed.status);
      if (!list(listed.body?.items).some((item) => item?.kind === "bot" && item.id === botId)) throw coded("nothing", NOTHING_TO_MOVE, { final: true, refusal: { code: "nothing", params: {} } });
    }

    /** Refused before anything is copied: a bot too big to carry, or one the destination has no room for. */
    async function fits() {
      const measured = await call(here, "GET", `${route}/size`);
      // A Cloud from before a move said how much it would carry: nothing is measured, so nothing goes.
      if (measured.status === 404 && fromKey === "cloud") throw refuse("updateCloud", at(fromKey));
      if (!measured.ok || !Number.isSafeInteger(measured.body?.bytes)) throw noAnswer(fromKey, measured.status);
      const size = measured.body;
      if (size.overCap) throw refuse("overCap", { ...names, count: count(size.cap), limit: count(limits.files) });
      if (size.files > limits.files) throw refuse("tooManyFiles", { ...names, count: count(size.files), limit: count(limits.files) });
      const [chats, memory] = await Promise.all([
        source.read(`/api/cloud-send/chats?attachments=1&scope=${await scope()}`).then(answer),
        source.read(`/api/cloud-send/memory?bot=${botId}`).then(answer),
      ]);
      if (!chats.ok || !memory.ok) throw noAnswer(fromKey, chats.ok ? memory.status : chats.status);
      const attachments = list(chats.body?.attachments).reduce((sum, item) => sum + (Number.isSafeInteger(item?.size) ? item.size : 0), 0);
      const bytes = size.bytes + attachments + Buffer.byteLength(JSON.stringify(memory.body ?? null), "utf8");
      if (bytes > limits.bytes) throw refuse("tooBig", { ...names, size: gb(bytes), limit: gb(limits.bytes) });
      const room = await call(there, "GET", `/api/cloud-send/files?bot=${botId}`);
      const free = room.ok && Number.isSafeInteger(room.body?.space?.freeBytes) ? room.body.space.freeBytes : null;
      if (free !== null && free < bytes + FREE_MARGIN_BYTES) throw refuse(arrivesHere ? "noRoomHere" : "noRoom", { ...names, free: gb(free), size: gb(bytes + FREE_MARGIN_BYTES) });
      return { bytes, files: size.files };
    }

    /** The destination's own word on the bot: absent (the copy makes it, held), held for this move, or a line that this
     * move holds again. A bot live there is the person's own and is never taken over. */
    async function heldThere() {
      const kept = await call(there, "GET", route);
      if (sentence(kept.body?.leaving)) throw refuse("leaving", { ...names, other: sentence(kept.body.leaving) });
      if (kept.status === 404) return { name: move.bot.name };
      if (!kept.ok) throw Object.assign(new Error(sentence(kept.body?.error) ?? "No answer."), { status: kept.status, ...(kept.status === 403 ? { code: "signed_out", place: move.team.name } : {}) });
      const line = kept.body?.movedTo;
      if (!line) throw refuse(arrivesHere ? "alreadyThereHere" : "alreadyThere", names);
      const leaving = { id: origin.id, name: origin.name };
      // A line there that names a third place is out of date once the bot is live where this move takes it from (movable,
      // which ran first) and not live at that third place.
      if (line.state === "moved" && !line.back && line.team?.id !== origin.id) {
        await notLiveAt(line.team);
        await call(there, "POST", route, { v: 1, state: "repoint", team: leaving, from: line.team.id });
      }
      const held = await call(there, "POST", route, { v: 1, state: said.arriving.returning, team: leaving });
      if (held.ok) return { name: move.bot.name };
      if (held.status === 400) throw refuse("update", at(toKey));
      if (held.body?.shared) throw refuse(arrivesHere ? "sharedHere" : "shared", names);
      throw refuse(arrivesHere ? "alreadyThereHere" : "alreadyThere", names, { detail: held.body?.error });
    }

    /** The place a line names has no live bot of this id: asked there, over its owner's session. One this app can't ask
     * (another computer, or out of reach) leaves the line as it is and the move refused. */
    async function notLiveAt(named) {
      const key = named?.id === "my-cloud" ? "cloud" : /^place-(s[0-9a-f]{8})$/u.exec(String(named?.id))?.[1] ?? (named?.id === resolve(COMPUTER)?.id ? COMPUTER : null);
      const naming = { ...names, other: sentence(named?.name) ?? "" };
      const place = key && key !== fromKey && key !== toKey ? resolve(key) : null;
      if (!place) throw refuse("unchecked", naming);
      const listed = await Promise.resolve().then(async () => (await place.via(gate.through).session()).call("GET", "/api/bots?messages=0")).catch((error) => {
        if (error?.cancelled) throw error;
        return { ok: false };
      });
      if (!listed.ok) throw refuse("unchecked", naming);
      const bot = list(listed.body?.bots).find((entry) => entry?.id === botId);
      if (bot && !bot.movedTo) throw refuse("liveThere", naming);
    }

    /** What the place it leaves is not asked: a move that stopped let go of the bot there as it stopped, and another move
     * may hold it by now. */
    const LET_GO = { ok: true, status: 200, body: null };
    /** Lets go of both holds, past the gate a cancel closed. The source's must end; the destination's copy stays hidden
     * either way. */
    async function release() {
      if (moveOf(botId)?.switching) throw new Error("A move at its switch only goes forward.");
      if (far) return releaseBoth();
      const freed = moveOf(botId)?.stopped ? LET_GO : await answer(await mine().read(hold, { method: "DELETE" }));
      // A move refused before it began there has nothing held there, and asks that place nothing.
      if (!freed.ok || !moveOf(botId)?.there) return freed;
      try {
        const place = to(move.to.key);
        const session = place && place.environmentId === move.to.environmentId ? await place.session() : null;
        const freedThere = session ? await session.call("DELETE", lineHold) : null;
        if (freedThere && !freedThere.ok && freedThere.status !== 404) log(`place move: ${move.team.name} keeps ${move.bot.name}'s copy held (${freedThere.body?.error ?? freedThere.status})`);
      } catch (error) { log(`place move: ${move.team.name} keeps ${move.bot.name}'s copy held (${error?.message ?? error})`); }
      return freed;
    }

    /** A bot leaving a place that is not this computer stays where it is: the place it was going to keeps its copy as the
     * line of where it lives (it draws no row while it is held), and the place it is in lets it go on. Both are asked,
     * and both must end. */
    async function releaseBoth() {
      const unanswered = (error) => ({ ok: false, status: 0, body: { error: sentence(error?.message) ?? "No answer." } });
      const letLineGo = async () => {
        const session = await found().session(), gone = await session.call("DELETE", lineHold);
        if (gone.status !== 409) return gone;
        // Let go of already, by a pass that failed before this one: it is the line of where the bot lives again.
        const kept = await session.call("GET", route);
        return kept.ok && kept.body?.movedTo?.state === "moved" && kept.body.movedTo.back !== true ? kept : gone;
      };
      const line = moveOf(botId)?.there ? await Promise.resolve().then(letLineGo).catch(unanswered) : { ok: true, status: 200, body: null };
      const freed = moveOf(botId)?.stopped ? LET_GO : await Promise.resolve().then(async () => answer(await (await mine().session()).fetch(hold, { method: "DELETE" }))).catch(unanswered);
      if (freed.ok) note(botId, { holdAt: undefined });
      if (!freed.ok || line.ok || line.status === 404) return freed;
      log(`place move: ${move.team.name} keeps ${move.bot.name}'s line held (${line.body?.error ?? line.status})`);
      return line;
    }

    /** The bot is where it went: read there, and live. */
    async function liveThere() {
      const kept = await call(there, "GET", route);
      const listed = await call(there, "GET", "/api/bots?messages=0");
      const bot = list(listed.body?.bots).find((entry) => entry?.id === botId);
      if (!kept.ok || kept.body?.movedTo || !listed.ok || !bot || bot.movedTo) throw new Error(`${move.bot.name} is not live on ${move.team.name} yet.`);
    }

    const team = { id: move.team.id, name: move.team.name };
    const lost = () => Object.assign(new Error(`${origin.name} let go of ${move.bot.name} while the move waited.`), { restart: true });
    /** The hold of a place whose holds lapse is asked for again. One that lapsed is a new hold, with a new time: the bot
     * may have worked in between, so the move starts again from the copy. */
    async function stillHeld() {
      const since = moveOf(botId)?.holdAt;
      if (!far || since === undefined) return;
      const held = await call(here, "POST", route, { v: 1, state: said.leaving.moving, team, lapse: true });
      if (!held.ok || held.body?.movedTo?.state !== "moving" || held.body.movedTo.at !== since) throw lost();
    }
    /** A step that relies on that hold: asked for before it, and now and then while it runs. */
    async function whileHeld(work) {
      if (!far) return work();
      await stillHeld();
      let gone = false;
      const beat = setInterval(() => { stillHeld().catch((error) => { if (error?.restart) gone = true; }); }, renewMs);
      beat.unref?.();
      try {
        const done = await work();
        if (gone) throw lost();
        return done;
      } finally { clearInterval(beat); }
    }
    /** The place the bot goes to still holds its copy for this move: asked just before the place it leaves switches, so
     * that once it has, nothing but a computer that sleeps keeps the bot from being live there. */
    async function stillComing() {
      const kept = await call(there, "GET", route);
      if (!kept.ok) throw noAnswer(toKey, kept.status);
      const line = kept.body?.movedTo;
      if (!line?.back || line.team?.id !== origin.id || kept.body?.holding === false) {
        throw Object.assign(new Error(`${move.team.name} no longer holds ${move.bot.name}'s copy for this move.`), { restart: true });
      }
    }

    /** Its code, in its place on this computer before the bot is live here. With none here any more, or none that can be
     * placed, the bot arrives without it rather than live nowhere: where it left still has all of it. */
    async function placeHere() {
      const place = () => code.place().then((placed) => { note(botId, { placed }); });
      for (;;) {
        try {
          return await place().catch(async (error) => {
            if (error?.held !== false) throw error;
            await call(there, "POST", route, { v: 1, state: said.arriving.returning, team: { id: origin.id, name: origin.name } });
            await place();
          });
        } catch (error) {
          const stuck = stuckCode(moveOf(botId)?.project);
          if (!error?.own && !stuck) throw error;
          if (!error.gone && !stuck) continue;
          log(`place move: ${move.bot.name}'s code could not be placed here, and stays on ${origin.name}`);
          return note(botId, { placed: { how: "stayed" } });
        }
      }
    }

    /** The bot is made live where it goes, after the place it left switched. Forward only: a line there that is no longer
     * held for this move is held again first, as the bot is live nowhere until this answers. */
    async function arrive() {
      if (code && arrivesHere && !moveOf(botId)?.placed) await placeHere();
      const on = list(moveOf(botId)?.held).filter((key) => typeof key === "string" && AUTOMATION.test(key));
      const ask = () => call(there, "POST", route, { v: 1, state: said.arriving.arrived, team: { id: origin.id, name: origin.name }, on });
      let arrived = await ask();
      if (arrived.status === 409 && arrived.body?.held === false) {
        const kept = await call(there, "GET", route);
        if (!kept.ok || kept.body?.movedTo) {
          await call(there, "POST", route, { v: 1, state: said.arriving.returning, team: { id: origin.id, name: origin.name } });
          arrived = await ask();
        } else arrived = kept;
      }
      if (!arrived.ok) return arrived;
      const off = arrived.body?.arrived?.offHere;
      const namesOf = (entries) => list(entries).map((entry) => sentence(typeof entry === "string" ? entry : entry?.name)).filter(Boolean).slice(0, 20);
      if (record(off) && (list(off.webhooks).length || list(off.mcpServers).length)) note(botId, { offHere: { webhooks: namesOf(off.webhooks), tools: namesOf(off.mcpServers) } });
      await liveThere();
      return arrived;
    }

    /** Carried between two other places: this computer's own line for the bot named the place it left, and names where it
     * lives now. A line that names neither (or none here) is left as it is. */
    async function pointHere() {
      const self = resolve(COMPUTER);
      if (!self) throw noAnswer(COMPUTER);
      const session = await self.session();
      const kept = await session.call("GET", route);
      if (kept.status === 404 || (kept.ok && kept.body?.movedTo?.team?.id !== origin.id)) return;
      if (!kept.ok) throw noAnswer(COMPUTER, kept.status);
      const pointed = await session.call("POST", route, { v: 1, state: "repoint", team, from: origin.id });
      if (pointed.ok) return;
      if (pointed.status !== 409) throw noAnswer(COMPUTER, pointed.status);
      log(`place move: this computer's line for ${move.bot.name} still names ${origin.name} (${pointed.body?.error ?? pointed.status})`);
    }
    /** Where it went makes it live (once), then this computer's line says so. */
    async function arriveCarried() {
      if (moveOf(botId)?.arrived !== true) {
        const arrived = await arrive();
        if (!arrived.ok) return arrived;
        note(botId, { arrived: true });
      }
      await pointHere();
      return { ok: true, status: 200, body: null };
    }

    return {
      engine: {
        move: (options) => step(() => (options?.final === true ? whileHeld : (work) => work())(async () => {
          await send.get().send({ reason: "move", final: options?.final === true, scope: await scope() });
          if (options?.final === true) await code?.carry();
        })),
        check: () => step(() => whileHeld(async () => send.get().check({ scope: await scope(), stopped: () => moveOf(botId)?.cancelled === true }))),
      },
      myCloud: {
        /** The phases' words for the source's hold, as a place of the person's own takes them. */
        async call(method, _route, body) {
          if (method === "DELETE") return release();
          if (body?.state === "moving") {
            return step(async () => {
              const held = await call(here, "POST", route, { v: 1, state: said.leaving.moving, team, ...(far ? { lapse: true } : {}) });
              if (held.status === 409 && typeof held.body?.busy === "string") return held;
              if (held.status === 409 && held.body?.shared) throw refuse(far ? "sharedThere" : "sharedHere", far ? at(fromKey) : names);
              if (sentence(held.body?.leaving)) throw refuse("elsewhere", { ...names, other: sentence(held.body.leaving) });
              if (!held.ok) throw Object.assign(new Error(sentence(held.body?.error) ?? "No answer."), { status: held.status });
              // A place the bot leaves holds the bot itself, never a line that says where it lives.
              if (far && held.body?.movedTo?.state !== "moving") throw refuse("notThere", { ...names, other: sentence(held.body?.movedTo?.team?.name) ?? "" });
              if (far) note(botId, { holdAt: held.body?.movedTo?.at });
              return held;
            });
          }
          // The place the bot left switched in `done`: what is left is where it goes making it live.
          if (carried) return arriveCarried();
          if (far) return arrive();
          // Past the switch: the source keeps the bot as the line of where it lives, and the move says done only once the
          // bot is read live where it went.
          const moved = () => call(here, "POST", route, { v: 1, state: said.leaving.moved, team });
          let kept = await moved();
          if (kept.status === 409 && kept.body?.held === false) {
            // Its hold here is gone while it is live there: held again, so it is never live in both.
            await call(here, "POST", route, { v: 1, state: said.leaving.moving, team });
            kept = await moved();
          }
          if (kept.ok) await liveThere();
          return kept;
        },
      },
      prepare: () => step(async () => {
        await movable();
        await bothMoveBots();
        await goesAlong();
        const sized = moveOf(botId)?.sized ? {} : { sized: await fits() };
        await code?.prepare();
        return sized;
      }),
      team: {
        begin: () => step(async () => { if (await before(toKey, botId) === "taken") throw refuse(arrivesHere ? "alreadyThereHere" : "alreadyThere", names); const begun = await heldThere(); note(botId, { there: true }); return begun; }),
        /** The switch. Whether the person cancelled is read, and the switch written down, in one go: from then on the move
         * only goes forward, and the source is never let go of again. */
        async done() {
          const going = moveOf(botId);
          if (!going?.switching) {
            await step(async () => { await movable(); await bothMoveBots(); await stillHeld(); if (code && arrivesHere) await whileHeld(code.ready); else if (code) { const placed = await whileHeld(code.place); note(botId, { placed }); } if (far) await stillComing(); })
              .catch((error) => { throw Object.assign(error, error?.cancelled ? {} : { restart: true }); });
          }
          const decided = note(botId, (kept) => (kept.cancelled ? null : { ...kept, switching: true }));
          if (!decided) throw cancelledError();
          onChange();
          /** Nothing switched: what was held for this move no longer is, so the move holds and copies again. */
          const again = (answered) => {
            note(botId, { switching: undefined, code: "failed", params: undefined, detail: sentence(answered.body?.error) ?? undefined });
            return Object.assign(new Error(sentence(answered.body?.error) ?? "The copy was no longer held."), { restart: true });
          };
          if (far) {
            // The place it leaves switches first: its hold is the one that lapses, and one that lapsed is refused here,
            // before anything is live where it goes.
            const kept = await call(here, "POST", route, { v: 1, state: said.leaving.moved, team });
            if (kept.ok) { if (arrivesHere && record(kept.body?.stays)) note(botId, { stays: kept.body.stays }); return; }
            if (kept.status === 409 && kept.body?.held === false) throw again(kept);
            throw Object.assign(new Error(sentence(kept.body?.error) ?? `${origin.name} did not answer.`), { status: kept.status });
          }
          const on = list(decided.held).filter((key) => typeof key === "string" && AUTOMATION.test(key));
          const arrived = await call(there, "POST", route, { v: 1, state: said.arriving.arrived, team: { id: origin.id, name: origin.name }, on });
          if (arrived.ok) return;
          // `moved`: that place moved to another home whole and takes nothing any more.
          if (arrived.status === 409 && (arrived.body?.held === false || arrived.body?.code === "moved")) {
            // Live there already: an earlier try's switch took.
            const kept = await call(there, "GET", route);
            if (kept.ok && !kept.body?.movedTo) return;
            throw again(arrived);
          }
          throw Object.assign(new Error(sentence(arrived.body?.error) ?? `${move.team.name} did not answer.`), { status: arrived.status });
        },
      },
      /** Carried between two other places, the send's record of what went is deleted once the move is over (done, cancelled
       * or refused), unless another move between the same two places still uses it. */
      close: async () => {
        const kept = moveOf(botId);
        if (kept && kept.phase !== "done" && !kept.cancelled && !kept.stopped) return;
        // Past the gate a cancel closed.
        await code?.drop([() => mine().session(), () => found().session()]);
        if (!carried) return;
        if (moves().some((other) => other.bot.id !== botId && other.phase !== "done" && !other.cancelled && sourceKey(other) === fromKey && other.to?.key === toKey)) return;
        try { const store = pairStore(); if (store.remove) store.remove(); else store.write(null); } catch (error) { log(`place move: ${error?.message ?? error}`); }
      },
    };
  }

  /** The code that could not be carried, by the bot and the place, once its move is no longer in the journal: this run of the
   * app remembers, so that the person can close the line and move the bot without it. */
  const unmoved = new Map();
  /** Another try is asked for: what failed before does not count. */
  const forget = (only) => { for (const move of moves()) if ((only === null || move.bot.id === only) && move.stopped && record(move.project)) note(move.bot.id, { project: { id: move.project.id, folder: move.project.folder, ...(move.project.agreed ? { agreed: move.project.agreed } : {}) } }); };

  const count = (value) => value.toLocaleString("en-US");
  const gb = (bytes) => (bytes >= GB ? `${Math.max(1, Math.round(bytes / GB * 10) / 10)} GB` : `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`);

  const engine = createTeamMove({
    journal, open, inTeam: () => true, log, now, ...(timers ? { timers } : {}),
    onChange: () => onChange(),
    cancelled: (move) => move.cancelled === true && !move.switching,
    waits(move) {
      if (!from()) return PLACE_WAIT_MS;
      if (reachable(move)) return 0;
      // A place the person removed takes no bot; one at its switch is still finished once that place is back.
      if (move.phase !== "switch" && farKeys(move).some((key) => forgotten(key))) return 0;
      return PLACE_WAIT_MS;
    },
  });

  /** The place what is left of the move needs that can't be reached now, or null. Once the place a bot leaves has
   * switched, only where it goes is asked (and once that made it live, only this computer): the bot is live nowhere until
   * it is. */
  const unreached = (move) => {
    const asked = leavesFar(move) && move.teamDone === true ? (move.arrived === true ? [COMPUTER] : [move.to.key, COMPUTER]) : [sourceKey(move), move.to.key, COMPUTER];
    return asked.find((key) => !resolve(key)) ?? null;
  };
  const reachable = (move) => unreached(move) === null;
  /** The words for the place that can't be reached now; at a switch the place it leaves has made, the place it goes to. */
  const unreachedWords = (move) => {
    const key = unreached(move) ?? (leavesFar(move) && move.teamDone === true && move.arrived !== true ? move.to.key : null);
    return key === COMPUTER ? { here: true } : key ? { place: wordsOf(move, key).place } : undefined;
  };

  const failedLine = (code, move, params) => (code === "signed_out" ? t("native.placeMove.signedOut", { ...farWords(move), ...params })
    : code === "unreachable" && params?.here === true ? t("native.placeMove.unreachableHere")
    : code === "unreachable" ? t("native.placeMove.unreachable", { ...farWords(move), ...params })
    : t(comesHere(move) ? "native.placeMove.back.failed" : leavesFar(move) ? "native.placeMove.relay.failed" : "native.placeMove.failed", words(move)));

  /** A move as a page draws it: `error` says what happened and what to do, `detail` is what was answered, to copy. */
  function shown(move) {
    const done = move.phase === "done", reached = reachable(move);
    const state = done ? "done" : move.cancelled && !move.switching ? "cancelling" : move.switching || move.phase === "switch" ? "finishing"
      : move.stopped ? "refused" : move.failing ? "failed" : !reached ? "waiting" : "moving";
    const at = state === "moving" ? progress.get(move.bot.id) : null;
    const params = record(move.params) ? move.params : undefined;
    // What the phases themselves said (the check's own sentence, a switch that did not answer), when it is not the line.
    const said = typeof move.error === "string" && !["failed", "unreachable", "signed_out"].some((code) => failedLine(code, move, params) === move.error) && state !== "refused" ? move.error : null;
    const stuck = state === "finishing" && (move.retryAt > now() || !reached);
    const error = stuck ? failedLine("unreachable", move, unreachedWords(move)) : state === "refused" ? (PLACE_MOVE_REFUSALS[move.code] && params ? t(PLACE_MOVE_REFUSALS[move.code], params) : move.error ?? failedLine("failed", move))
      : state === "failed" ? failedLine(move.code, move, params) : state === "waiting" ? failedLine("unreachable", move, unreachedWords(move)) : null;
    return { bot: { id: move.bot.id, name: move.bot.name }, to: { key: move.to.key, name: move.team.name }, ...(leavesFar(move) ? { from: { key: sourceKey(move), name: move.from.name } } : {}),
      state, step: move.phase, cancel: !done && !move.switching && !move.cancelled,
      ...(at ? { progress: at } : {}), ...(error ? { error } : {}), ...(error && move.code ? { code: move.code } : {}), ...(error && (said ?? move.detail) ? { detail: said ?? move.detail } : {}),
      ...(done && record(move.offHere) ? { offHere: move.offHere } : {}), ...(done && comesHere(move) && record(move.placed) && move.placed.how !== "same" ? { project: move.placed.how === "stayed" ? { how: "stayed" } : { how: move.placed.how, folder: shownFolder(move.placed.folder, homedir()), ...(move.placed.left ? { left: shownFolder(move.placed.left, homedir()), ...(move.placed.partly ? { partly: true } : {}) } : {}) } } : {}) };
  }

  return {
    kick: () => engine.kick(),
    /** Every move not closed yet, oldest first. */
    views: () => moves().filter((move) => !move.told && record(move.to) && record(move.from)).map(shown),
    /** Starts moving `bot` to the place with `key` from the place with the key `from` (this computer's, unless said); one
     * already on its way there goes on. Neither end may be this computer: then it carries the bot between the two.
     * `code`: the person agreed that the project in `code.folder` (as they read it) goes along, by the lines in `code.said`. */
    start({ bot, key, from: fromKey = COMPUTER, code = null }) {
      const origin = resolve(fromKey), place = resolve(key);
      if (!ID.test(String(bot?.id ?? "")) || typeof bot.name !== "string") throw refuse("gone", { bot: "", place: place?.name ?? "" });
      if (!origin || !place || fromKey === key) throw coded("unreachable", t("native.placeMove.notAPlace"));
      const going = moveOf(bot.id);
      if (going && going.phase !== "done" && !going.stopped && !going.cancelled) {
        // This computer is "this computer" in a sentence on its own page, whatever name other places know it by.
        if ((going.to?.key !== key || sourceKey(going) !== fromKey) && comesHere(going)) throw refuse("elsewhereHere", { bot: bot.name });
        if (going.to?.key !== key || sourceKey(going) !== fromKey) throw refuse("elsewhere", { bot: bot.name, place: place.name, other: going.team.name });
        return engine.kick();
      }
      if (going?.cancelled) throw coded("cancelling", t(comesHere(going) ? "native.placeMove.cancellingHere" : "native.placeMove.cancelling", { bot: bot.name, place: going.team.name }));
      gates.delete(bot.id);
      progress.delete(bot.id);
      unmoved.delete(`${bot.id} ${key}`);
      const kept = parseTeamMoves(journal.read());
      journal.write({ v: 1, moves: [...kept.moves.filter((move) => move.bot.id !== bot.id && !(move.phase === "done" && move.told)),
        { bot: { id: bot.id, name: bot.name }, team: { id: place.id, name: place.name }, to: { key, environmentId: place.environmentId },
          from: { id: origin.id, name: origin.name, ...(fromKey === COMPUTER ? {} : { key: fromKey, environmentId: origin.environmentId }) }, ...(typeof code?.folder === "string" ? { project: { id: randomUUID(), folder: code.folder.slice(0, 300), ...(Array.isArray(code.said) ? { agreed: code.said } : {}) } } : {}), phase: "copy", startedAt: now() }] });
      onChange();
      return engine.kick();
    },
    /** The person's decision to stop, kept before anything acts on it; false once the move is at its switch or over. */
    cancel(botId) {
      const decided = note(botId, (move) => (move.phase === "done" || move.switching ? null : { ...move, cancelled: true }));
      if (!decided) return false;
      if (stuckCode(decided.project)) unmoved.set(`${botId} ${decided.to.key}`, decided.project);
      gates.get(botId)?.abort();
      progress.delete(botId);
      onChange();
      void engine.kick();
      return true;
    },
    /** `only`: this bot's move alone; without it every one that failed or stopped. */
    retry(only = null) { forget(only); return engine.retry(only); },
    /** Why this bot's code could not be carried to the place with `key` the last time it was to go there; null once it goes
     * there, or another try is asked for. */
    codeStuck: (botId, key) => stuckCode((moveOf(botId)?.to?.key === key ? moveOf(botId).project : null) ?? unmoved.get(`${botId} ${key}`)),
    /** The line was closed. */
    seen(botId) {
      note(botId, (move) => (move.phase === "done" ? { ...move, told: true } : null));
      onChange();
    },
    /** Where this bot is on its way to; null when it is not, or its move stopped. */
    going: (botId) => { const move = moveOf(botId); return move && move.phase !== "done" && !move.stopped ? move.team.name : null; },
    /** The bots on their way now, by id. */
    moving: () => moves().filter((move) => move.phase !== "done" && move.to).map((move) => move.bot.id),
    /** The moves on their way now that have the place with `key` at one end. */
    movingWith: (key) => moves().filter((move) => move.phase !== "done" && move.to && (move.to.key === key || sourceKey(move) === key)).map((move) => move.bot.id),
    close: () => engine.close(),
  };
}
