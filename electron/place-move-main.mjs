// Main's side of moving one bot from this computer to a server of the person's own (place-move.mjs), behind
// `features.moveBetweenPlaces`: the two places as the move asks them, what a page is told, and the channels this
// computer's page starts, follows and cancels a move through.
//
// Security: a destination is only ever a place own-places.mjs lists (a server whose own word is that this window's
// sign-in is its one owner's, at the identity it first proved that), named by its key; the page never gives an address
// or a saved entry, and gets none. Each run proves the sign-in again (own-home-main.mjs openServerSession) before it
// reads or writes anything there.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { shownFolder } from "./move-lending.mjs";
import { openServerSession, serverRequests } from "./own-home-main.mjs";
import { bothSignals, createPlaceMove } from "./place-move.mjs";
import { readyAis } from "./places-together.mjs";
import nativeText from "./native-text.cjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const ID = /^[\w-]{1,128}$/u;
const KEY = /^s[0-9a-f]{8}$/u;
/** The switch, and each place's word on whether it moves one bot, are read at most this often. */
const KNOWN_MS = 60_000;
const ASK_MS = 10_000;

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
      close: async () => {},
    }),
    via: (through) => build((route, init) => through((signal) => { const own = timed(init); return localRequest(route, { ...own, signal: bothSignals(signal, own.signal) }); })),
  });
  return build((route, init) => localRequest(route, timed(init)));
}

/** A server of the person's own as a place of a move: this window's sign-in there, proved to be its owner's each time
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
 * other places name it. `publish()`: the moves changed, for the page. `blocked()`: every bot of this
 * computer is moving, or has moved, to one home: no bot moves alone then, and one on its way that has not reached its
 * switch stops.
 */
export function installPlaceMove({ ipcMain, cloudPage, localRequest, fetch: fetchImpl, ownPlaces, installation, journal, sendState, openPlace, publish = () => {}, blocked = () => false, now = Date.now, log = () => {},
  t = nativeText.englishText.t, ...engineDeps }) {
  const local = async (route) => { const response = await localRequest(route, { signal: AbortSignal.timeout(ASK_MS), headers: { accept: "application/json" } }); return response.ok ? response.json() : null; };
  let flag = false, flagAt = -Infinity, self = null, selfAsking = null;

  /** The switch, from this computer's server; one that does not answer just now leaves it as it was. */
  async function switchedOn() {
    if (now() - flagAt < KNOWN_MS) return flag;
    flagAt = now();
    const config = await local("/api/config").catch(() => null);
    if (record(config)) flag = config.features?.moveBetweenPlaces === true;
    return flag;
  }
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
    // A computer at home takes a bot only from its own app: only a server is a place to move to.
    if (place && (places.places() ?? []).find((listed) => listed.key === key)?.kind !== "own-server") return null;
    // After a start the places are listed again once the window is in front: a move that waits asks for that look.
    if (!place) places?.look?.();
    return place ? serverPlace({ key, place, fetch: fetchImpl, t }) : null;
  };

  const moves = createPlaceMove({
    from: () => { if (!self) void readSelf(); return self; },
    to: destination,
    forgotten: (key) => ownPlaces()?.knows(key) === false,
    journal, sendState, now, log, t,
    onChange: () => publish(),
    ...engineDeps,
  });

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
          if (Number(described.body.capabilities?.botMove) >= 1) state = "ready";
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

  /** The servers of the person's own a bot of this computer could move to, each with why not when it can't. */
  async function targets() {
    if (!(await switchedOn())) return { on: false, places: [], moves: [] };
    await readSelf();
    if (sweep()) return { on: true, places: [], moves: moves.views() };
    const listed = (ownPlaces()?.places() ?? []).filter((place) => !place.off && place.kind === "own-server");
    const places = await Promise.all(listed.map(async (place) => ({ key: place.key, name: place.name, state: place.state === "ready" ? await takesBots(place.key) : "offline" })));
    return { on: true, places, moves: moves.views() };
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
  ipcMain.handle("place-move:facts", localPage("place-move:facts", async (botId, key) => {
    if (!(await switchedOn()) || !ID.test(String(botId))) return null;
    const place = destination(key), bot = await botHere(String(botId));
    if (!place || !bot) return null;
    const [instances, changes, there] = await Promise.all([
      local("/api/instances").catch(() => null),
      local(`/api/cloud-send/changes?bots=${encodeURIComponent(bot.id)}`).catch(() => null),
      place.read("/api/instances", { timeoutMs: ASK_MS }).then(answer).then((got) => (got.ok ? got.body : null), () => null),
    ]);
    return { ...moveFacts({ bot, instances, there, folder: shownFolder(changes?.facts?.folder ?? null, homedir()) }), to: { key: place.key, name: place.name } };
  }));
  ipcMain.handle("place-move:start", localPage("place-move:start", async (botId, key) => {
    if (!(await switchedOn())) throw new Error(t("native.placeMove.off"));
    if (sweep()) throw new Error(t("native.home.alreadyMoving"));
    await readSelf();
    const bot = ID.test(String(botId)) ? await botHere(String(botId)) : null;
    const place = destination(key);
    if (!bot) throw new Error(t("native.placeMove.refused.gone"));
    if (!place) throw new Error(t("native.placeMove.notAPlace"));
    // Said at once, before a move is written down: the engine refuses the same when it runs.
    if (bot.defaultBot) throw new Error(t("native.placeMove.refused.default", { bot: bot.name, place: place.name }));
    if (bot.chiefOfStaff) throw new Error(t("native.placeMove.refused.chief", { bot: bot.name, place: place.name }));
    const takesIt = await takesBots(key);
    if (takesIt !== "ready") throw new Error(t(takesIt === "shared" ? "native.placeMove.refused.shared" : takesIt === "update" ? "native.placeMove.refused.update" : "native.placeMove.unreachable", { bot: bot.name, place: place.name }));
    void Promise.resolve().then(() => moves.start({ bot: { id: bot.id, name: bot.name }, key: place.key })).catch((error) => log(`place move: ${error?.message ?? error}`));
    return { started: true };
  }));
  ipcMain.handle("place-move:cancel", localPage("place-move:cancel", (botId) => ({ cancelled: moves.cancel(String(botId)), moves: moves.views() })));
  ipcMain.handle("place-move:retry", localPage("place-move:retry", () => { void moves.retry(); return { moves: moves.views() }; }));
  ipcMain.handle("place-move:seen", localPage("place-move:seen", (botId) => { moves.seen(String(botId)); return { moves: moves.views() }; }));
  ipcMain.handle("place-move:open", localPage("place-move:open", (key) => {
    const place = KEY.test(String(key)) ? ownPlaces()?.place(key) ?? null : null;
    if (place) openPlace?.({ id: place.id });
    return { opened: Boolean(place) };
  }));

  return {
    /** Goes on with the moves the journal holds: at launch, and when the places changed. */
    kick: async () => { if (!moves.moving().length) return; sweep(); await readSelf(); return moves.kick(); },
    sweep,
    moving: () => moves.moving(),
    views: () => moves.views(),
    start: (input) => moves.start(input),
    cancel: (botId) => moves.cancel(botId),
    targets,
    close: () => { clearInterval(watch); moves.close(); },
  };
}
