// Moving one bot from one of the person's own places to another ("Move to Mac mini"), run by this app's main process:
// the only actor with a proven sign-in at each place. The send a move uses (cloud-send.mjs) carries the bot; the phases
// and their journal are team-move.mjs's (copy, freeze, final, check, switch, done), so a move goes on after the app quits.
//
// Each end is a place: `{ key, id, name, environmentId, read(route, init), session(), via(through) }`. `id` is what the
// other end calls it in a hold (`computer-<installation>`, `place-s<8 hex>`); `session()` is its owner's session, proved
// again for each run; `via(through)` is the same place with every request passed through `through`.
//
// What is different from a move to My Cloud:
//   - Only the bot goes: its settings, skills, memory, files, chats, routines and webhooks. Nothing of the person's is
//     read here or written there: no login, saved secret, key, 1Password token, connected app, profile or what bots
//     learned about them. An app event stays too: it needs a connected app, and carrying one would stop it here.
//   - The copy at the destination is made held (hidden, no turns) from its first write, and is live only by the switch.
//   - A bot too big to carry is refused before anything is copied.
//   - The person can cancel until the switch: the decision is kept in the journal, every request of the move reads it
//     first, and the request under way is aborted.
//
// Security: `only` below is the whole of what a move may write at the destination; any other write is refused here, before
// it is sent, whatever the send asked for.
import { createCloudSend } from "./cloud-send.mjs";
import { createTeamMove, parseTeamMoves } from "./team-move.mjs";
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
const CARRIED = new Set(["bot", "skill", "routine", "webhook", "imported-skill", "library-skill"]);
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
  noRoom: "native.placeMove.refused.noRoom",
});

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
    return key === `bot:${botId}` || /^(?:routine|webhook|imported-skill|library-skill):/u.test(key) ? null : no;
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
  return {
    ...session,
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
 *   onChange?(): void,
 *   limits?: { bytes: number, files: number },
 *   lookMs?: number,
 *   now?(): number,
 *   timers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   patience?: object,
 *   createSend?: typeof createCloudSend,
 *   log?(line: string): void,
 *   t?(key: string, params?: Record<string, string | number>): string,
 * }} deps `from()`: the place the bots are in (this computer), once its own server said who it is. `to(key)`: the place
 * with that key, once this app has proved it is the person's own; null while it has not, or can't reach it. `forgotten(key)`: the person removed that
 * place from this app. `sendState(file)`: where one pair's send keeps what went (`pairFile`).
 */
export function createPlaceMove({ from, to, forgotten = () => false, journal, sendState, onChange = () => {}, limits = PLACE_MOVE_LIMITS, lookMs, now = Date.now, timers, patience, createSend = createCloudSend, log = () => {},
  t = nativeText.englishText.t }) {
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
  const words = (move) => ({ bot: move.bot.name, place: move.team.name });
  const refuse = (code, params, extra = {}) => coded(code, t(PLACE_MOVE_REFUSALS[code], params), { final: true, refusal: { code, params }, ...extra });

  function open(move) {
    const botId = move.bot.id, names = words(move), gate = gateOf(botId);
    const origin = move.from;
    const mine = () => {
      const place = from();
      if (!place) throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: 503 });
      if (place.id !== origin.id) throw refuse("changed", names);
      return place;
    };
    const source = { read: (route, init) => mine().via(gate.through).read(route, init), session: () => mine().via(gate.through).session() };
    const found = () => {
      const place = to(move.to.key);
      if (!place) throw coded("unreachable", t("native.placeMove.unreachable", names));
      if (place.environmentId !== move.to.environmentId) throw refuse("changed", names);
      return place;
    };
    const target = () => found().via(gate.through);
    const here = lazy(() => source.session());
    const there = lazy(() => target().session());
    const call = async (side, method, route, body, options) => (await side.get()).call(method, route, body, options);
    let token = null;
    const scope = async () => {
      if (token) return token;
      const asked = await call(here, "POST", "/api/cloud-send/scope", { v: 1, bots: [botId] });
      if (!asked.ok || typeof asked.body?.scope !== "string") throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: asked.status });
      return (token = asked.body.scope);
    };
    const send = lazy(() => createSend({
      local: botOnlyRead(source),
      cloud: {
        origin: () => PAIR,
        asleep: () => false,
        read: (route) => target().read(route),
        open: async () => botOnlySession(await there.get(), { botId, from: origin, log }),
      },
      handoff: () => Promise.reject(coded("bot_only", "Nothing of yours but the bot moves.")),
      store: sendState(pairFile(mine().environmentId, move.to.environmentId)),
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
        note(botId, { code, params: undefined, detail: sentence(error?.message) ?? "No answer." });
        throw Object.assign(new Error(failedLine(code, names)), { ...(error?.final ? { final: true } : {}), ...(error?.restart ? { restart: true } : {}) });
      }
    };

    /** Both places say they move one bot: asked before the first hold, and again just before the switch. */
    async function bothMoveBots() {
      const [mine, theirs] = await Promise.all([source.read("/.well-known/openmausbot/environment").then(answer), target().read("/.well-known/openmausbot/environment").then(answer)]);
      if (!mine.ok) throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: mine.status });
      if (!theirs.ok) throw coded("unreachable", t("native.placeMove.unreachable", names), { status: theirs.status });
      if (theirs.body?.environmentId !== move.to.environmentId) throw refuse("changed", names);
      if (!(Number(mine.body?.capabilities?.botMove) >= 1)) throw refuse("sharedHere", names);
      if (!(Number(theirs.body?.capabilities?.botMove) >= 1)) {
        // Someone else can sign in there, or it is on a release from before a server took one bot: a server that knows
        // the move's words says which, and begins nothing while it is shared.
        const asked = await call(there, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-returning", team: { id: origin.id, name: origin.name } });
        throw refuse(asked.status === 409 && asked.body?.shared === true ? "shared" : "update", names);
      }
    }

    /** The bot as this place has it now: still here, one that moves alone, and not on its way anywhere else. */
    async function movable() {
      const listed = await call(here, "GET", "/api/bots?messages=0");
      if (!listed.ok) throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: listed.status });
      const bot = list(listed.body?.bots).find((entry) => entry?.id === botId);
      if (!bot) throw refuse("gone", names);
      if (bot.defaultBot) throw refuse("default", names);
      if (bot.chiefOfStaff) throw refuse("chief", names);
      if (bot.movedTo && bot.movedTo.team?.id !== move.team.id) throw refuse("elsewhere", { ...names, other: sentence(bot.movedTo.team?.name) ?? "" });
      return bot;
    }

    /** Refused before anything is copied: a bot too big to carry, or one the destination has no room for. */
    async function fits() {
      const measured = await call(here, "GET", `/api/bot-moves/${botId}/size`);
      if (!measured.ok || !Number.isSafeInteger(measured.body?.bytes)) throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: measured.status });
      const size = measured.body;
      if (size.overCap) throw refuse("overCap", { ...names, count: count(size.cap), limit: count(limits.files) });
      if (size.files > limits.files) throw refuse("tooManyFiles", { ...names, count: count(size.files), limit: count(limits.files) });
      const [chats, memory] = await Promise.all([
        source.read(`/api/cloud-send/chats?attachments=1&scope=${await scope()}`).then(answer),
        source.read(`/api/cloud-send/memory?bot=${botId}`).then(answer),
      ]);
      if (!chats.ok || !memory.ok) throw Object.assign(new Error(t("native.home.localNoAnswer")), { status: chats.ok ? memory.status : chats.status });
      const attachments = list(chats.body?.attachments).reduce((sum, item) => sum + (Number.isSafeInteger(item?.size) ? item.size : 0), 0);
      const bytes = size.bytes + attachments + Buffer.byteLength(JSON.stringify(memory.body ?? null), "utf8");
      if (bytes > limits.bytes) throw refuse("tooBig", { ...names, size: gb(bytes), limit: gb(limits.bytes) });
      const room = await call(there, "GET", `/api/cloud-send/files?bot=${botId}`);
      const free = room.ok && Number.isSafeInteger(room.body?.space?.freeBytes) ? room.body.space.freeBytes : null;
      if (free !== null && free < bytes + FREE_MARGIN_BYTES) throw refuse("noRoom", { ...names, free: gb(free), size: gb(bytes + FREE_MARGIN_BYTES) });
      return { bytes, files: size.files };
    }

    /** The destination's own word on the bot: absent (the copy makes it, held), held for this move, or a line that this
     * move holds again. A bot live there is the person's own and is never taken over. */
    async function heldThere() {
      const kept = await call(there, "GET", `/api/bot-moves/${botId}`);
      if (kept.status === 404) return { name: move.bot.name };
      if (!kept.ok) throw Object.assign(new Error(sentence(kept.body?.error) ?? "No answer."), { status: kept.status, ...(kept.status === 403 ? { code: "signed_out" } : {}) });
      if (!kept.body?.movedTo) throw refuse("alreadyThere", names);
      const held = await call(there, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-returning", team: { id: origin.id, name: origin.name } });
      if (held.ok) return { name: move.bot.name };
      if (held.status === 400) throw refuse("update", names);
      if (held.body?.shared) throw refuse("shared", names);
      throw refuse("alreadyThere", names, { detail: held.body?.error });
    }

    /** Lets go of both holds. The source's must end; the destination's copy stays hidden either way. */
    async function release() {
      if (moveOf(botId)?.switching) throw new Error("A move at its switch only goes forward.");
      const freed = await answer(await mine().read(`/api/bot-moves/${botId}`, { method: "DELETE" }));
      // A move refused before it began there has nothing held there, and asks that place nothing.
      if (!freed.ok || !moveOf(botId)?.there) return freed;
      try {
        const place = to(move.to.key);
        const session = place && place.environmentId === move.to.environmentId ? await place.session() : null;
        const freedThere = session ? await session.call("DELETE", `/api/bot-moves/${botId}`) : null;
        if (freedThere && !freedThere.ok && freedThere.status !== 404) log(`place move: ${move.team.name} keeps ${move.bot.name}'s copy held (${freedThere.body?.error ?? freedThere.status})`);
      } catch (error) { log(`place move: ${move.team.name} keeps ${move.bot.name}'s copy held (${error?.message ?? error})`); }
      return freed;
    }

    /** The bot is where it went: read there, and live. */
    async function liveThere() {
      const kept = await call(there, "GET", `/api/bot-moves/${botId}`);
      const listed = await call(there, "GET", "/api/bots?messages=0");
      const bot = list(listed.body?.bots).find((entry) => entry?.id === botId);
      if (!kept.ok || kept.body?.movedTo || !listed.ok || !bot || bot.movedTo) throw new Error(`${move.bot.name} is not live on ${move.team.name} yet.`);
    }

    const team = { id: move.team.id, name: move.team.name };
    return {
      engine: {
        move: (options) => step(async () => send.get().send({ reason: "move", final: options?.final === true, scope: await scope() })),
        check: () => step(async () => send.get().check({ scope: await scope(), stopped: () => moveOf(botId)?.cancelled === true })),
      },
      myCloud: {
        /** The phases' words for the source's hold, as a place of the person's own takes them. */
        async call(method, _route, body) {
          if (method === "DELETE") return release();
          if (body?.state === "moving") {
            return step(async () => {
              const held = await call(here, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-moving", team });
              if (held.status === 409 && typeof held.body?.busy === "string") return held;
              if (held.status === 409 && held.body?.shared) throw refuse("sharedHere", names);
              if (!held.ok) throw Object.assign(new Error(sentence(held.body?.error) ?? "No answer."), { status: held.status });
              return held;
            });
          }
          // Past the switch: the source keeps the bot as the line of where it lives, and the move says done only once the
          // bot is read live where it went.
          const moved = () => call(here, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-moved", team });
          let kept = await moved();
          if (kept.status === 409 && kept.body?.held === false) {
            // Its hold here is gone while it is live there: held again, so it is never live in both.
            await call(here, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-moving", team });
            kept = await moved();
          }
          if (kept.ok) await liveThere();
          return kept;
        },
      },
      prepare: () => step(async () => {
        await movable();
        await bothMoveBots();
        if (moveOf(botId)?.sized) return {};
        return { sized: await fits() };
      }),
      team: {
        begin: () => step(async () => { const begun = await heldThere(); note(botId, { there: true }); return begun; }),
        /** The switch. Whether the person cancelled is read, and the switch written down, in one go: from then on the move
         * only goes forward, and the source is never let go of again. */
        async done() {
          const going = moveOf(botId);
          if (!going?.switching) await step(async () => { await movable(); await bothMoveBots(); }).catch((error) => { throw Object.assign(error, error?.cancelled ? {} : { restart: true }); });
          const decided = note(botId, (kept) => (kept.cancelled ? null : { ...kept, switching: true }));
          if (!decided) throw cancelledError();
          onChange();
          const on = list(decided.held).filter((key) => typeof key === "string" && AUTOMATION.test(key));
          const arrived = await call(there, "POST", `/api/bot-moves/${botId}`, { v: 1, state: "place-arrived", team: { id: origin.id, name: origin.name }, on });
          if (arrived.ok) return;
          if (arrived.status === 409 && arrived.body?.held === false) {
            // Live there already: an earlier try's switch took.
            const kept = await call(there, "GET", `/api/bot-moves/${botId}`);
            if (kept.ok && !kept.body?.movedTo) return;
            // Nothing switched: its copy there is no longer held for this move, so the move holds and copies again.
            note(botId, { switching: undefined, code: "failed", params: undefined, detail: sentence(arrived.body?.error) ?? undefined });
            throw Object.assign(new Error(sentence(arrived.body?.error) ?? "The copy was no longer held."), { restart: true });
          }
          throw Object.assign(new Error(sentence(arrived.body?.error) ?? `${move.team.name} did not answer.`), { status: arrived.status });
        },
      },
      close: async () => {},
    };
  }

  const count = (value) => value.toLocaleString("en-US");
  const gb = (bytes) => (bytes >= GB ? `${Math.max(1, Math.round(bytes / GB * 10) / 10)} GB` : `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`);

  const engine = createTeamMove({
    journal, open, inTeam: () => true, log, now, ...(timers ? { timers } : {}),
    onChange: () => onChange(),
    cancelled: (move) => move.cancelled === true && !move.switching,
    waits(move) {
      if (!from()) return PLACE_WAIT_MS;
      if (to(move.to?.key)) return 0;
      // A place the person removed takes no bot; one at its switch is still finished once that place is back.
      if (move.phase !== "switch" && forgotten(move.to?.key)) return 0;
      return PLACE_WAIT_MS;
    },
  });

  const failedLine = (code, names) => t(code === "signed_out" ? "native.placeMove.signedOut" : code === "unreachable" ? "native.placeMove.unreachable" : "native.placeMove.failed", names);

  /** A move as a page draws it: `error` says what happened and what to do, `detail` is what was answered, to copy. */
  function shown(move) {
    const done = move.phase === "done", names = words(move);
    const state = done ? "done" : move.cancelled && !move.switching ? "cancelling" : move.switching || move.phase === "switch" ? "finishing"
      : move.stopped ? "refused" : move.failing ? "failed" : !to(move.to?.key) ? "waiting" : "moving";
    const at = state === "moving" ? progress.get(move.bot.id) : null;
    // What the phases themselves said (the check's own sentence, a switch that did not answer), when it is not the line.
    const said = typeof move.error === "string" && !["failed", "unreachable", "signed_out"].some((code) => failedLine(code, names) === move.error) && state !== "refused" ? move.error : null;
    const stuck = state === "finishing" && (move.retryAt > now() || !to(move.to?.key));
    const error = stuck ? failedLine("unreachable", names) : state === "refused" ? (PLACE_MOVE_REFUSALS[move.code] && record(move.params) ? t(PLACE_MOVE_REFUSALS[move.code], move.params) : move.error ?? failedLine("failed", names))
      : state === "failed" ? failedLine(move.code, names) : state === "waiting" ? failedLine("unreachable", names) : null;
    return { bot: { id: move.bot.id, name: move.bot.name }, to: { key: move.to.key, name: move.team.name }, state, step: move.phase, cancel: !done && !move.switching && !move.cancelled,
      ...(at ? { progress: at } : {}), ...(error ? { error } : {}), ...(error && move.code ? { code: move.code } : {}), ...(error && (said ?? move.detail) ? { detail: said ?? move.detail } : {}) };
  }

  return {
    kick: () => engine.kick(),
    /** Every move not closed yet, oldest first. */
    views: () => moves().filter((move) => !move.told && record(move.to) && record(move.from)).map(shown),
    /** Starts moving `bot` to the place with `key`; one already on its way there goes on. */
    start({ bot, key }) {
      const origin = from(), place = to(key);
      if (!ID.test(String(bot?.id ?? "")) || typeof bot.name !== "string") throw refuse("gone", { bot: "", place: place?.name ?? "" });
      if (!origin || !place) throw coded("unreachable", t("native.placeMove.notAPlace"));
      const going = moveOf(bot.id);
      if (going && going.phase !== "done" && !going.stopped && !going.cancelled) {
        if (going.to?.key !== key) throw refuse("elsewhere", { bot: bot.name, place: place.name, other: going.team.name });
        return engine.kick();
      }
      if (going?.cancelled) throw coded("cancelling", t("native.placeMove.cancelling", { bot: bot.name, place: going.team.name }));
      gates.delete(bot.id);
      progress.delete(bot.id);
      const kept = parseTeamMoves(journal.read());
      journal.write({ v: 1, moves: [...kept.moves.filter((move) => move.bot.id !== bot.id && !(move.phase === "done" && move.told)),
        { bot: { id: bot.id, name: bot.name }, team: { id: place.id, name: place.name }, to: { key, environmentId: place.environmentId }, from: { id: origin.id, name: origin.name }, phase: "copy", startedAt: now() }] });
      onChange();
      return engine.kick();
    },
    /** The person's decision to stop, kept before anything acts on it; false once the move is at its switch or over. */
    cancel(botId) {
      const decided = note(botId, (move) => (move.phase === "done" || move.switching ? null : { ...move, cancelled: true }));
      if (!decided) return false;
      gates.get(botId)?.abort();
      progress.delete(botId);
      onChange();
      void engine.kick();
      return true;
    },
    retry: () => engine.retry(),
    /** The line was closed. */
    seen(botId) {
      note(botId, (move) => (move.phase === "done" ? { ...move, told: true } : null));
      onChange();
    },
    /** The bots on their way now, by id. */
    moving: () => moves().filter((move) => move.phase !== "done" && move.to).map((move) => move.bot.id),
    close: () => engine.close(),
  };
}
