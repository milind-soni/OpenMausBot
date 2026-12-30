// Main's side of moving one bot between places of the person's own (place-move.mjs): to a server of their own, back to
// this computer from such a server or from My Cloud, and between two of those, carried by this computer. Here are the
// places as the move asks them, what a page is told, and the channels this computer's page starts, follows and cancels a
// move through.
//
// Security: the other place is only ever one own-places.mjs lists (a server whose own word is that this window's
// sign-in is its one owner's, at the identity it first proved that), named by its key, or My Cloud by the Admin's last
// verified word, signed in to with the Admin's own code. The page never gives an address or a saved entry, and gets
// none. Each run proves the sign-in again (own-home-main.mjs openServerSession) before it reads or writes anything there.
// A bot comes back, or is carried on, only from the place this computer's own line for it names: the page names the bot
// and where it goes, never where from.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { codeLines, codeSaid, codeThere, lookAtCode, lookUntil, takesCode } from "./move-code.mjs";
import { shownFolder } from "./move-lending.mjs";
import { openServerSession, serverRequests } from "./own-home-main.mjs";
import { bothSignals, createPlaceMove, movesOneBot } from "./place-move.mjs";
import { readyAis } from "./places-together.mjs";
import nativeText from "./native-text.cjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const ID = /^[\w-]{1,128}$/u;
const KEY = /^s[0-9a-f]{8}$/u;
const COMPUTER = "computer", CLOUD = "cloud";
const ENVIRONMENT = "/.well-known/openmausbot/environment";
/** The switch, and each place's word on whether it moves one bot, are read at most this often. */
const KNOWN_MS = 60_000;
const ASK_MS = 10_000;
const SESSION_KEPT_MS = 2 * 60_000;
/** After My Cloud did not say who it is, it is not asked again for this long: each ask may cost one of the Admin's codes. */
const CLOUD_AGAIN_MS = 3 * 60_000;

async function answer(response) {
  const text = await response.text();
  try { return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null }; }
  catch { return { ok: response.ok, status: response.status, body: null }; }
}

/** This computer as a place of a move: its own server, asked as its owner. */
export function computerPlace({ localRequest, installation, name, environmentId }) {
  const timed = ({ timeoutMs, signal, ...init } = {}) => ({ ...init, signal: signal ?? AbortSignal.timeout(timeoutMs ?? 120_000) });
  const build = (request) => ({
    key: "computer", id: `computer-${installation}`, name, environmentId,
    read: (route, init) => request(route, init),
    session: async () => ({
      call: async (method, route, body, options) => answer(await request(route, { method, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })),
      upload: async (route, bytes, type) => answer(await request(route, { method: "POST", headers: { "content-type": type }, body: bytes })),
      fetch: (route, init) => request(route, init),
      close: async () => {},
    }),
    via: (through) => build((route, init) => through((signal) => { const own = timed(init); return localRequest(route, { ...own, signal: bothSignals(signal, own.signal) }); })),
  });
  return build((route, init) => localRequest(route, timed(init)));
}

/** A server of the person's own, or another computer of theirs, as a place of a move: this window's sign-in there, proved to be its owner's each time
 * a session opens. `place`: as own-places.mjs lists it for main. */
export function serverPlace({ key, place, fetch: fetchImpl, t = nativeText.englishText.t }) {
  const chosen = { origin: place.origin, environmentId: place.environmentId, name: place.name };
  const build = (asked) => ({
    key, id: `place-${key}`, name: place.name, environmentId: place.environmentId,
    read: (route, { method = "GET", ...init } = {}) => serverRequests(chosen, asked).request(method, route, init),
    session: () => openServerSession(chosen, asked, t),
    via: (through) => build((url, init = {}) => through((signal) => fetchImpl(url, { ...init, signal: bothSignals(signal, init.signal) }))),
  });
  return build(fetchImpl);
}

/** My Cloud as the place a bot comes back from: its owner's session, opened with the Admin's code and kept for the whole
 * move (move-session.mjs). `open()`: that session; it refuses once My Cloud is no longer the one this place was made for. */
export function cloudPlace({ environmentId, name, open }) {
  const build = (through) => {
    const request = async (route, { timeoutMs = 120_000, signal, ...init } = {}) => {
      const session = await open();
      const own = signal ?? AbortSignal.timeout(timeoutMs);
      return through ? through((gate) => session.fetch(route, { ...init, signal: bothSignals(gate, own) })) : session.fetch(route, { ...init, signal: own });
    };
    const call = async (method, route, body, options) => answer(await request(route, { method, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    const upload = async (route, bytes, type) => answer(await request(route, { method: "POST", headers: { "content-type": type }, body: bytes }));
    return { key: CLOUD, id: "my-cloud", name, environmentId, read: request, session: async () => { await open(); return { call, upload, fetch: request, close: async () => {} }; }, via: (next) => build(next) };
  };
  return build(null);
}

/** The place this computer's own line says the bot lives on now, by its key; null for a bot that lives here, is on its
 * way, or went into a team. */
export function livesOnKey(bot) {
  const id = record(bot?.movedTo) && bot.movedTo.state === "moved" && bot.movedTo.back !== true ? bot.movedTo.team?.id : null;
  if (id === "my-cloud") return CLOUD;
  const key = typeof id === "string" && id.startsWith("place-") ? id.slice("place-".length) : "";
  return KEY.test(key) ? key : null;
}

/** What moving this bot there leaves behind, from what both places say; a page draws the lines. */
export function moveFacts({ bot, instances, there, folder }) {
  const used = list(instances?.instances).find((instance) => instance?.instanceId === bot.modelSelection?.instanceId || instance?.id === bot.modelSelection?.instanceId);
  const ai = record(used) && typeof used.displayName === "string" ? { name: used.displayName.slice(0, 60), kind: String(used.driverKind ?? "").slice(0, 40) } : null;
  const ready = there ? readyAis(there) : null;
  return {
    bot: { id: bot.id, name: bot.name },
    // Unknown (that place did not say) is not "missing": only a place that answered and lacks it is said to.
    ai: ai && ready && !ready.some((entry) => entry.kind === ai.kind) ? ai : null,
    folder: folder ?? null,
  };
}

/**
 * @param {{
 *   ipcMain: { handle(channel: string, handler: (...args: any[]) => unknown): void },
 *   cloudPage(event: unknown): "local" | "cloud" | null,
 *   localRequest(route: string, init?: RequestInit): Promise<Response>,
 *   fetch: typeof fetch,
 *   ownPlaces(): { places(): any[] | null, place(key: string): any | null, knows(key: string): boolean, look?(): void } | null,
 *   cloud?(): { origin: string, open(): Promise<any>, done?(): void } | null,
 *   cloudTakes?(): boolean,
 *   installation(): Promise<string | null>,
 *   journal: { read(): unknown, write(value: unknown): void },
 *   sendState(file: string): { read(): unknown, write(value: unknown): void },
 *   openPlace?(place: { id: string }): void,
 *   publish?(): void,
 *   blocked?(): boolean,
 *   now?(): number,
 *   log?(line: string): void,
 *   t?(key: string, params?: Record<string, string | number>): string,
 * }} deps `cloudPage`: which of the person's pages asks. `localRequest`: this computer's server, as its owner. `fetch`:
 * this window's own requests, with its sign-ins. `ownPlaces()`: own-places.mjs. `installation()`: this computer as
 * other places name it. `cloud()`: My Cloud while the Admin's last verified word is that it is this person's and
 * ready, with its owner's session for a move (`open`) and `done()` once no move needs that session; null otherwise.
 * `cloudTakes()`: the Admin lets this person's bots move to My Cloud, from wherever they live. Only a move that begins
 * asks: one under way goes on, and a bot on My Cloud can always leave it.
 * `left(botId, fromKey)`: a bot this app moved left that place for good (to this computer, or carried on elsewhere).
 * `toCloud`: the moves of chosen bots to My Cloud: whether one has this bot now, taking it out of one that stopped, and
 * `settle`, seeing to what a stopped one left there.
 * `publish()`: the moves changed, for the page. `blocked()`: every bot of this computer is moving, or has moved, to one
 * home: no bot moves alone then, and one on its way that has not reached its switch stops. `more()`: what else the page
 * is told with the places (one-home-main.mjs: My Cloud as a place, and the cards bots put up to move).
 */
export function installPlaceMove({ ipcMain, cloudPage, localRequest, fetch: fetchImpl, ownPlaces, cloud = () => null, cloudTakes = () => false, installation, journal, sendState, openPlace, publish = () => {}, blocked = () => false, more = () => ({}), now = Date.now, log = () => {},
  left = () => {}, toCloud = { has: () => false, leave: () => {} }, t = nativeText.englishText.t, ...engineDeps }) {
  const local = async (route) => { const response = await localRequest(route, { signal: AbortSignal.timeout(ASK_MS), headers: { accept: "application/json" } }); return response.ok ? response.json() : null; };
  let self = null, selfAsking = null;
  /** This computer as a place, once its server has said who it is. */
  function readSelf() {
    if (self || selfAsking) return selfAsking;
    selfAsking = (async () => {
      try {
        const [described, connections, mine] = await Promise.all([local("/.well-known/openmausbot/environment"), local("/api/cloud-connections").catch(() => null), installation()]);
        const environmentId = described?.environmentId;
        if (typeof environmentId !== "string" || !mine) return;
        self = computerPlace({ localRequest, installation: mine, environmentId, name: String(connections?.computer?.label ?? "").trim().slice(0, 80) || t("place.local") });
      } catch (error) { log(`place move: this computer did not say who it is (${error?.message ?? error})`); } finally { selfAsking = null; }
    })();
    return selfAsking;
  }
  const destination = (key) => {
    if (!KEY.test(String(key))) return null;
    const places = ownPlaces(), place = places?.place(key) ?? null;
    // After a start the places are listed again once the window is in front: a move that waits asks for that look.
    if (!place) places?.look?.();
    return place ? serverPlace({ key, place, fetch: fetchImpl, t }) : null;
  };

  /** My Cloud as a place, once it has said who it is over its owner's session; asked again when the Admin names another. */
  let mine = null, mineAsking = null, sessionOut = false, cloudSilentAt = -Infinity;
  function readCloud() {
    const home = cloud();
    if (!home) { mine = null; return Promise.resolve(null); }
    if (mine?.origin === home.origin) return Promise.resolve(mine.place);
    if (!mineAsking && now() - cloudSilentAt < CLOUD_AGAIN_MS) return Promise.resolve(null);
    const origin = home.origin;
    const unreachable = () => Object.assign(new Error(t("native.placeMove.unreachable", { place: t("cloudSetup.myCloud") })), { code: "unreachable" });
    const open = async () => {
      const current = cloud();
      if (!current || current.origin !== origin) throw unreachable();
      // A session that could not be opened just now is not asked for again yet: each try may cost one of the Admin's codes,
      // and a move that waits tries again by itself.
      if (now() - cloudSilentAt < CLOUD_AGAIN_MS) throw unreachable();
      sessionOut = true;
      try { return await current.open(); } catch (error) { cloudSilentAt = now(); throw error; }
    };
    return (mineAsking ??= (async () => {
      try {
        const described = await (await open()).call("GET", ENVIRONMENT, undefined, { timeoutMs: ASK_MS });
        const environmentId = described.ok ? described.body?.environmentId : null;
        if (typeof environmentId === "string" && environmentId) mine = { origin, place: cloudPlace({ environmentId, name: t("cloudSetup.myCloud"), open }) };
        else cloudSilentAt = now();
      } catch (error) { cloudSilentAt = now(); log(`place move: My Cloud did not say who it is (${error?.message ?? error})`); } finally { mineAsking = null; }
      return mine?.origin === origin ? mine.place : null;
    })());
  }
  /** The other end of a move, by its key: a server of the person's own, or My Cloud. */
  const other = (key) => {
    if (key !== CLOUD) return destination(key);
    const home = cloud();
    if (home && mine?.origin === home.origin) return mine.place;
    void readCloud();
    return null;
  };
  /** The session at My Cloud is signed out once no move comes from there any more. */
  const settle = () => {
    if (!sessionOut || mineAsking || moves.movingWith(CLOUD).length) return;
    sessionOut = false;
    try { cloud()?.done?.(); } catch {}
  };
  /** After a confirm read My Cloud: the person may never press Move, and opening it again soon reuses the session (each
   * new one costs one of the Admin's codes). */
  let settling = null;
  const settleSoon = () => {
    if (settling) clearTimeout(settling);
    settling = setTimeout(() => { settling = null; settle(); }, SESSION_KEPT_MS);
    settling.unref?.();
  };

  const moves = createPlaceMove({
    from: () => { if (!self) void readSelf(); return self; },
    to: other,
    forgotten: (key) => key !== CLOUD && ownPlaces()?.knows(key) === false,
    journal, sendState, now, log, t,
    // Nothing of the bot goes to My Cloud while a stopped move's copy there is not this computer's line for sure: seen to
    // after the bot arrived, it would hide the one that is live.
    before: async (key, botId) => {
      const left = key === CLOUD ? await toCloud.settle?.(botId) : null;
      if (left === "silent") throw Object.assign(new Error(t("native.placeMove.unreachable", { place: t("cloudSetup.myCloud") })), { code: "unreachable", place: t("cloudSetup.myCloud") });
      return left === "refused" ? "taken" : null;
    },
    onChange: () => { settle(); told(); publish(); },
    ...engineDeps,
  });

  /** Each bot that left another place by a move, said once per run of this app (`left`), and again after a restart. */
  const said = new Set();
  function told() {
    for (const view of moves.views()) {
      if (view.state !== "done" || !view.from || said.has(view.bot.id)) continue;
      said.add(view.bot.id);
      try { left(view.bot.id, view.from.key); } catch (error) { log(`place move: ${error?.message ?? error}`); }
    }
  }

  /** Whether each place moves one bot, by its own word, kept KNOWN_MS. */
  const takes = new Map();
  async function takesBots(key) {
    const known = takes.get(key);
    if (known && now() - known.at < KNOWN_MS) return known.state;
    const place = destination(key);
    let state = "offline";
    if (place) {
      try {
        const described = await answer(await place.read("/.well-known/openmausbot/environment", { timeoutMs: ASK_MS }));
        if (described.ok && described.body?.environmentId === place.environmentId) {
          if (movesOneBot(described.body.capabilities)) state = "ready";
          else {
            // A server that knows the move's words says whether someone else can sign in; an older one knows none of them.
            const asked = await answer(await place.read(`/api/bot-moves/${randomUUID()}`, { method: "POST", timeoutMs: ASK_MS, headers: { "content-type": "application/json" },
              body: JSON.stringify({ v: 1, state: "place-returning", team: { id: self?.id ?? "computer-this", name: self?.name ?? "This computer" } }) }));
            state = asked.status === 409 && asked.body?.shared === true ? "shared" : "update";
          }
        }
      } catch {}
    }
    takes.set(key, { at: now(), state });
    return state;
  }

  /** A move of everything wins: a bot on its way alone stops unless it is at its switch, which it finishes. */
  function sweep() {
    let whole = false;
    try { whole = blocked() === true; } catch {}
    if (whole) for (const botId of moves.moving()) moves.cancel(botId);
    return whole;
  }
  const watch = setInterval(() => { if (moves.moving().length) sweep(); }, KNOWN_MS / 4);
  watch.unref?.();

  /** The servers and other computers of the person's own a bot of this computer could move to, each with why not when it
   * can't. */
  async function targets() {
    await readSelf();
    const here = self ? { here: { id: self.environmentId, name: self.name } } : {};
    if (sweep()) return { on: true, places: [], sources: [], moves: moves.views(), more: more(), ...here };
    const listed = (ownPlaces()?.places() ?? []).filter((place) => !place.off);
    const places = await Promise.all(listed.map(async (place) => ({ key: place.key, kind: place.kind, name: place.name, state: place.state === "ready" ? await takesBots(place.key) : "offline" })));
    // My Cloud is asked only when a move begins: each ask of it costs one of the Admin's codes.
    const sources = [...places, ...(cloud() ? [{ key: CLOUD, kind: "my-cloud", name: t("cloudSetup.myCloud"), state: "ready", ...(cloudTakes() ? {} : { onward: false }) }] : [])];
    return { on: true, places, sources, moves: moves.views(), more: more(), ...here };
  }

  /** The place this computer's own line says the bot lives on, as a place a move reads; null when it can't be named now. */
  async function livesOn(bot) {
    const key = livesOnKey(bot);
    const place = key === CLOUD ? await readCloud() : key ? destination(key) : null;
    return place ? { key, place } : null;
  }
  /** The place with `key` a bot of a line here may go to: this computer, a server of the person's own, or My Cloud. */
  const goesTo = async (key) => (key === COMPUTER ? self : key === CLOUD ? (cloud() ? readCloud() : null) : destination(key));
  /** Why no move to the place with `key` begins now, however far it is from there; null when one may. */
  const shut = (key) => (key === CLOUD && cloud() && !cloudTakes() ? t("native.placeMove.relay.cloud") : null);
  /** The AIs signed in at that place, by its own word; null when it did not say. */
  async function readyThere(key, place) {
    if (key === COMPUTER) return local("/api/instances").catch(() => null);
    const got = key === CLOUD ? await (await place.session()).call("GET", "/api/instances", undefined, { timeoutMs: ASK_MS }) : await answer(await place.read("/api/instances", { timeoutMs: ASK_MS }));
    return got.ok ? got.body : null;
  }
  /** What each confirm said of the bot's code, by the bot: a yes to that confirm takes the code along, and only that. */
  const agreed = new Map();
  /** Whether the project in this bot's folder goes along, and the lines that say so; null when it has no folder.
   * `from` and `going`: both places, and their names as the page says them (null for this computer). */
  async function codeFacts(bot, from, going, folder, words = t) {
    if (!folder) return null;
    const session = async (place) => (place === self ? { call: async (method, route, body, options) => answer(await localRequest(route, { method, signal: AbortSignal.timeout(options?.timeoutMs ?? ASK_MS), ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })) } : place.session());
    const names = { folder, from: from.name, place: going.name };
    const said = async (look, place = names.place) => ({ goes: look.goes, lines: codeLines(look, { ...names, place }, words), said: codeSaid(look, { ...names, place }), folder });
    // A computer's own server gives and takes a project only through the app on it.
    if ([from, going].some((end) => (ownPlaces()?.places() ?? []).some((listed) => listed.key === end.place.key && listed.kind === "home-computer"))) return said({ goes: false, why: "homeComputer" });
    try {
      const [source, target] = await Promise.all([session(from.place), session(going.place)]);
      const [there, here] = await Promise.all([target, source].map((side) => side.call("GET", ENVIRONMENT, undefined, { timeoutMs: ASK_MS })));
      if (!takesCode(there.body)) return said({ goes: false, why: "update" });
      if (!takesCode(here.body)) return said({ goes: false, why: "update" }, names.from);
      const look = await lookAtCode({ botId: bot.id, source, there: await codeThere(bot.id, target), until: lookUntil() });
      const stuck = look?.goes ? moves.codeStuck(bot.id, going.place.key) : null;
      // One that needed an update has just answered as one that has it.
      return look && said(stuck && stuck.why !== "update" ? { goes: false, ...stuck } : look);
    } catch (error) {
      log(`place move: ${bot.name}'s code was not read (${error?.message ?? error})`);
      return said({ goes: false, why: "unread" });
    }
  }
  /** What the page is told, which its next yes agrees to. */
  const noted = (botId, key, code) => { if (code?.goes) agreed.set(botId, { key, folder: code.folder }); else agreed.delete(botId); return code && { goes: code.goes, lines: code.lines, ...(code.goes ? { said: code.said } : {}) }; };
  const agreedCode = (botId, key) => { const code = agreed.get(botId); agreed.delete(botId); return code?.key === key ? { folder: code.folder } : null; };
  /** A folder on another place, as a page calls it: by its own name, as the path there says nothing here. */
  const folderName = (folder) => (typeof folder === "string" ? folder.split(/[\\/]/u).filter(Boolean).at(-1) ?? null : null);

  /** What the confirm says of a bot that lives on another place moving to the place with `key` (here, or carried on),
   * read at the place it is in over its owner's session. */
  async function factsFrom(line, key, words) {
    if (shut(key)) return null;
    const found = await livesOn(line), going = await goesTo(key);
    if (!found || !going || !self || found.key === key) return null;
    const session = await found.place.session();
    const [bots, instances, hooks, ready] = await Promise.all([session.call("GET", "/api/bots?messages=0", undefined, { timeoutMs: ASK_MS }), session.call("GET", "/api/instances", undefined, { timeoutMs: ASK_MS }),
      session.call("GET", "/api/webhooks", undefined, { timeoutMs: ASK_MS }), readyThere(key, going).catch(() => null)]);
    const bot = list(bots.body?.bots).find((entry) => record(entry) && entry.id === line.id);
    if (!bots.ok || !bot) return null;
    const webhooks = list(hooks.body?.webhooks).filter((hook) => record(hook) && hook.botId === line.id && hook.enabled === true).length;
    const folder = folderName(bot.cwd), code = await codeFacts({ id: line.id, name: line.name }, { place: found.place, name: found.place.name }, { place: going, name: key === COMPUTER ? null : going.name }, folder, words);
    return { ...moveFacts({ bot, instances: instances.ok ? instances.body : null, there: ready, folder: null }), code, bot: { id: line.id, name: String(bot.name ?? line.name) },
      to: { key, name: going.name }, from: { key: found.key, name: found.place.name }, webhooks };
  }

  async function botHere(botId) {
    const bots = list((await local("/api/bots?messages=0"))?.bots);
    return bots.find((entry) => record(entry) && entry.id === botId) ?? null;
  }

  const localPage = (channel, handler) => (event, ...args) => {
    if (cloudPage(event) !== "local") throw new Error(`${channel} is only available on this computer's page`);
    return handler(...args);
  };
  // Asked on every page: anywhere but this computer's own the answer is nothing, never a throw.
  ipcMain.handle("place-move:state", (event) => (cloudPage(event) === "local" ? targets().catch(() => ({ on: false, places: [], moves: [] })) : { on: false, places: [], moves: [] }));
  // What the confirm says, read before it shows: from this computer's server and the destination's, never from the page.
  async function factsOf(botId, key, words) {
    if (!ID.test(String(botId))) return null;
    await readSelf();
    const bot = await botHere(String(botId));
    if (bot && (key === COMPUTER || livesOnKey(bot))) return factsFrom(bot, String(key), words).catch(() => null).finally(settleSoon);
    const place = destination(key);
    if (!place || !bot) return null;
    const [instances, changes, there] = await Promise.all([
      local("/api/instances").catch(() => null),
      local(`/api/cloud-send/changes?bots=${encodeURIComponent(bot.id)}`).catch(() => null),
      place.read("/api/instances", { timeoutMs: ASK_MS }).then(answer).then((got) => (got.ok ? got.body : null), () => null),
    ]);
    const folder = shownFolder(changes?.facts?.folder ?? null, homedir());
    const code = self ? await codeFacts(bot, { place: self, name: null }, { place, name: place.name }, folder, words) : null;
    return { ...moveFacts({ bot, instances, there, folder }), code, to: { key: place.key, name: place.name } };
  }
  ipcMain.handle("place-move:facts", localPage("place-move:facts", async (botId, key) => {
    let facts = null;
    try { facts = await factsOf(botId, key); } finally { if (!facts) agreed.delete(String(botId)); }
    return facts && { ...facts, code: noted(facts.bot?.id ?? String(botId), String(key), facts.code) };
  }));
  const free = (bot) => { if (toCloud.has(bot.id)) throw new Error(t("native.placeMove.refused.elsewhere", { bot: bot.name, other: t("cloudSetup.myCloud") })); };
  /** Every move of one bot to another place begins here, and one move at a time has a bot: one on its way to My Cloud
   * refuses this one, and one that stopped is let go of as this one is written down. */
  function start(input) {
    free(input.bot);
    const run = moves.start(input);
    toCloud.leave(input.bot.id);
    return run;
  }
  /** The engine writes a move down before its first wait, so one it refuses is said to whoever started it. */
  const launch = (input) => { start(input)?.catch?.((error) => log(`place move: ${error?.message ?? error}`)); return { started: true }; };
  /** `said`: the folder whose code the person agreed goes along (null: none), from a card's yes (move-asks-main.mjs);
   * a menu's yes is the one its own confirm just showed. */
  async function begin(botId, key, said) {
    if (sweep()) throw new Error(t("native.home.alreadyMoving"));
    await readSelf();
    const bot = ID.test(String(botId)) ? await botHere(String(botId)) : null;
    if (bot) free(bot);
    if (key === COMPUTER) return startBack(bot, said);
    if (bot && livesOnKey(bot)) return startCarried(bot, String(key), said);
    const place = destination(key);
    if (!bot) throw new Error(t("native.placeMove.refused.gone"));
    if (!place) throw new Error(t("native.placeMove.notAPlace"));
    // Said at once, before a move is written down: the engine refuses the same when it runs.
    if (bot.defaultBot) throw new Error(t("native.placeMove.refused.default", { bot: bot.name, place: place.name }));
    if (bot.chiefOfStaff) throw new Error(t("native.placeMove.refused.chief", { bot: bot.name, place: place.name }));
    const takesIt = await takesBots(key);
    if (takesIt !== "ready") throw new Error(t(takesIt === "shared" ? "native.placeMove.refused.shared" : takesIt === "update" ? "native.placeMove.refused.update" : "native.placeMove.unreachable", { bot: bot.name, place: place.name }));
    return launch({ bot: { id: bot.id, name: bot.name }, key: place.key, code: said === undefined ? agreedCode(bot.id, place.key) : said });
  }
  ipcMain.handle("place-move:start", localPage("place-move:start", (botId, key) => begin(botId, key)));
  /** Brings a bot back to this computer from the place this computer's own line says it lives on. The Chief of Staff
   * and that place's own default bot are refused by the move itself, which reads the bot there. */
  async function startBack(line, said) {
    const from = livesOnKey(line);
    if (!line || !from || !self) throw new Error(t("native.placeMove.notAPlace"));
    const names = { bot: line.name, place: line.movedTo.team.name, from: line.movedTo.team.name };
    const found = await livesOn(line);
    if (!found) throw new Error(t("native.placeMove.unreachable", names));
    if (from !== CLOUD) {
      const takesIt = await takesBots(from);
      if (takesIt !== "ready") throw new Error(t(takesIt === "shared" ? "native.placeMove.back.shared" : takesIt === "update" ? "native.placeMove.refused.update" : "native.placeMove.unreachable", names));
    }
    return launch({ bot: { id: line.id, name: line.name }, key: COMPUTER, from, code: said === undefined ? agreedCode(line.id, COMPUTER) : said });
  }
  /** Carries a bot from the place this computer's own line says it lives on to another place of the person's own: this
   * computer reads it there and writes it where it goes, and keeps none of it. */
  async function startCarried(line, key, said) {
    const from = livesOnKey(line);
    if (!self || !from || key === from || (key !== CLOUD && !KEY.test(key))) throw new Error(t("native.placeMove.notAPlace"));
    const names = { bot: line.name, place: key === CLOUD ? t("cloudSetup.myCloud") : ownPlaces()?.place(key)?.name ?? "", from: line.movedTo.team.name };
    if (shut(key)) throw new Error(shut(key));
    // This computer's own line is pointed at where the bot lives after it: it takes part only while nobody else can sign in.
    const described = await local(ENVIRONMENT).catch(() => null);
    if (!movesOneBot(described?.capabilities)) throw new Error(t("native.placeMove.refused.sharedHere", names));
    for (const [end, words] of [[key, { shared: "native.placeMove.refused.shared", place: names.place }], [from, { shared: "native.placeMove.back.shared", place: names.from }]]) {
      if (end === CLOUD) continue;
      const takesIt = await takesBots(end);
      if (takesIt !== "ready") throw new Error(t(takesIt === "shared" ? words.shared : takesIt === "update" ? "native.placeMove.refused.update" : "native.placeMove.unreachable", { ...names, place: words.place }));
    }
    const [going, found] = await Promise.all([goesTo(key), livesOn(line)]);
    if (!going) throw new Error(t("native.placeMove.unreachable", names));
    if (!found) throw new Error(t("native.placeMove.unreachable", { ...names, place: names.from }));
    return launch({ bot: { id: line.id, name: line.name }, key, from, code: said === undefined ? agreedCode(line.id, key) : said });
  }
  ipcMain.handle("place-move:cancel", localPage("place-move:cancel", (botId) => ({ cancelled: moves.cancel(String(botId)), moves: moves.views() })));
  // `botId`, from a line that is about one bot: that bot's move alone.
  ipcMain.handle("place-move:retry", localPage("place-move:retry", (botId) => {
    // One that stopped is over once the bot is on its way to My Cloud.
    for (const id of moves.moving()) if (toCloud.has(id) && !moves.going(id)) moves.cancel(id);
    const asked = ID.test(String(botId ?? "")) ? String(botId) : null;
    // One to My Cloud that stopped would begin again: only once it is known that it may.
    const over = moves.views().filter((view) => view.state === "refused" && view.to.key === CLOUD && !cloudTakes()).map((view) => view.bot.id);
    if (!over.length) void moves.retry(asked);
    else for (const id of asked ? [asked] : moves.moving()) if (!over.includes(id)) void moves.retry(id);
    return { moves: moves.views() };
  }));
  ipcMain.handle("place-move:seen", localPage("place-move:seen", (botId) => { moves.seen(String(botId)); return { moves: moves.views() }; }));
  ipcMain.handle("place-move:open", localPage("place-move:open", (key) => {
    const place = KEY.test(String(key)) ? ownPlaces()?.place(key) ?? null : null;
    if (place) openPlace?.({ id: place.id });
    return { opened: Boolean(place) };
  }));

  return {
    /** Goes on with the moves the journal holds: at launch, and when the places changed. */
    kick: async () => { if (!moves.moving().length) return; sweep(); await readSelf(); if (moves.movingWith(CLOUD).length) await readCloud(); return moves.kick(); },
    sweep,
    moving: () => moves.moving(),
    views: () => moves.views(),
    /** Starts what "Move to" starts, for a bot of this computer or of a line here; it throws the sentence that says why not. */
    begin,
    shut,
    /** What a confirm would say of the bot's code now: null when it works in no folder, nothing at all when nobody could say. */
    code: async (botId, key, words) => (await factsOf(botId, key, words))?.code,
    /** Where the bot lives by this computer's own line for it: "computer", another place's key, or null when this
     * computer's server didn't say or the bot is no longer one of its own places'. */
    livesOn: async (botId) => { const bot = await botHere(botId).catch(() => null); return !bot ? null : !bot.movedTo || (bot.movedTo.state !== "moved" && bot.movedTo.back !== true) ? COMPUTER : livesOnKey(bot); },
    /** A place by its key with its owner's session, for a word about a move; null while it can't be reached. */
    async open(key) {
      await readSelf();
      const place = await goesTo(key);
      return place ? { name: place.name, environmentId: place.environmentId, session: await place.session().finally(() => { if (key === CLOUD) settleSoon(); }) } : null;
    },
    start,
    going: (botId) => moves.going(botId),
    cancel: (botId) => moves.cancel(botId),
    targets,
    close: () => { clearInterval(watch); if (settling) clearTimeout(settling); moves.close(); if (sessionOut) { sessionOut = false; try { cloud()?.done?.(); } catch {} } },
  };
}
