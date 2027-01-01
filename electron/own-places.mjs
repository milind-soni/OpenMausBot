// The person's own places besides this computer and My Cloud, for the one list (electron/places-together.mjs): servers
// they saved by hand, servers this app set up over ssh, and computers at home reached through a link they made for
// themselves. Main reads each one's bots over this window's own sign-in there and keeps what it gave last, so a place
// that can't be reached still shows the bots it had.
//
// Security: a place is listed only once its server said this window's sign-in is its one owner's (server/own-home.ts,
// `own: true`), and from then on only while the server at that saved entry is the same one: its identity is kept from
// the first time it proved that (`pins`), and never replaced by what answers later. A server that says the sign-in is
// not its owner's any more (others sign in there now), or that answers with another identity, is dropped with the rows
// kept for it. A team's Cloud, another Cloud of the account's and My Cloud are never asked here. A server set up over ssh
// is asked only while its tunnel is up, so nothing else listening on that port is sent this window's sign-in. A row is
// what a My Cloud row is (a name, a look, a state, a preview of at most PREVIEW_MAX characters); the file keeps names and
// looks only. An address never leaves main.
import { createHash } from "node:crypto";
import nodeFs from "node:fs";

import { handSaved, serverRequests } from "./own-home-main.mjs";

/** What each place gave last, kept through restarts: `{ v: 1, pins: { [saved entry]: environmentId }, seen: { [account]:
 * { [key]: { name, kind, lastSeenAt, bots: [{ id, threadId, name, look, section }] } } } }`. No preview is kept. */
export const PLACES_SEEN_FILE = "places-seen.json";
/** Each place is asked at most this often, and only while the window is the one the person is using. */
export const PLACES_EVERY_MS = 60_000;
/** A place whose reads fail is "reconnecting" this long, then "offline". */
export const RECONNECTING_MS = 2 * 60_000;
/** This computer's own identity is asked of its server this often until it answers. */
const SELF_EVERY_MS = 60_000;
/** A place that answers every minute has its last-seen time written this often, not each time. */
const SEEN_EVERY_MS = 10 * 60_000;
const TIMEOUT_MS = 10_000;
/** A bot's newest few messages, for its preview, as My Cloud's rows are read (places-together.mjs PREVIEW_LOOK). */
const BOTS_ROUTE = "/api/bots?messages=3";
const MAX_BOTS = 500;
const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ID = /^[\w-]{1,128}$/;
const COLOR = /^[\w#(),.% -]{1,64}$/;
const LOOK = ["color", "mascotBody", "mascotFaceColor", "mascotBodyColor", "mascotMaterial"];
const AVATAR_ACCEPT = "image/webp,image/png,image/jpeg,image/gif";
const KINDS = new Set(["own-server", "home-computer"]);

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A server's key in the one list: `s` and the 8 hex the bot link knows it by (server/bot-link/protocol.ts `peerKey`),
 * so a row here and the link's address for the same bot agree, and a key never holds an address. */
export const ownPlaceKey = (environmentId) => `s${createHash("sha256").update(environmentId).digest("hex").slice(0, 8)}`;

function seenBot(row) {
  if (!record(row) || !ID.test(String(row.id)) || !ID.test(String(row.threadId)) || typeof row.name !== "string" || !row.name.trim()) return null;
  const look = Object.fromEntries(LOOK.filter((part) => record(row.look) && typeof row.look[part] === "string" && COLOR.test(row.look[part])).map((part) => [part, row.look[part]]));
  return { id: row.id, threadId: row.threadId, name: row.name.trim().slice(0, 80), look, ...(typeof row.section === "string" && row.section && row.section.length <= 60 ? { section: row.section } : {}) };
}

/** The file as read back: anything it does not hold in the shape above is left out. */
export function parseSeen(value) {
  const pins = {}, seen = {};
  if (!record(value) || value.v !== 1) return { v: 1, pins, seen };
  for (const [id, environmentId] of Object.entries(record(value.pins) ? value.pins : {})) if (typeof environmentId === "string" && ENVIRONMENT_ID.test(environmentId)) pins[id] = environmentId;
  for (const [account, places] of Object.entries(record(value.seen) ? value.seen : {})) {
    if (!record(places)) continue;
    seen[account] = {};
    for (const [key, place] of Object.entries(places)) {
      if (!/^s[0-9a-f]{8}$/.test(key) || !record(place) || !KINDS.has(place.kind) || typeof place.name !== "string") continue;
      seen[account][key] = { name: place.name.slice(0, 80), kind: place.kind, lastSeenAt: Number.isFinite(place.lastSeenAt) ? place.lastSeenAt : null,
        bots: (Array.isArray(place.bots) ? place.bots : []).map(seenBot).filter(Boolean).slice(0, MAX_BOTS) };
    }
  }
  return { v: 1, pins, seen };
}

const keptBot = (row) => ({ id: row.id, threadId: row.threadId, name: row.name, look: Object.fromEntries(LOOK.filter((part) => row[part]).map((part) => [part, row[part]])), ...(row.section ? { section: row.section } : {}) });
const rowOfKept = (bot, key) => ({ home: key, id: bot.id, threadId: bot.threadId, name: bot.name, ...(bot.section ? { section: bot.section } : {}), ...bot.look });

async function answered(response) {
  const text = await response.text();
  try { return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null }; }
  catch { return { ok: response.ok, status: response.status, body: null }; }
}

const refused = (status) => status === 401 || status === 403;

/**
 * @param {{
 *   environments(): any[],
 *   fetch: typeof fetch,
 *   local(route: string, init?: RequestInit): Promise<Response>,
 *   tunnels?(): Record<string, { state: string }> | null,
 *   mine?(): string | null,
 *   home?(): { id: string } | null,
 *   seen: { read(): unknown, write(value: unknown): void },
 *   rows(body: unknown, key: string): { bots: any[], sections: string[], newBot: boolean },
 *   account(): string | null,
 *   switchedOn(): boolean,
 *   placeOff?(key: string): boolean,
 *   focused(): boolean,
 *   changed(): void,
 *   now?(): number,
 *   startQuietMs?: number,
 *   log?(line: string): void,
 * }} deps `environments()`: the saved places. `fetch`: this window's own requests, with its sign-ins. `local`: this
 * computer's server, as its owner. `tunnels()`: each ssh tunnel's state by saved entry (ssh-tunnels.mjs `view`).
 * `mine()`: My Cloud's address, which is never asked here. `home()`: the server of the person's own that is their home,
 * if one is. `rows`: a place's `GET /api/bots` answer as rows. `switchedOn()`: the person's one switch for their places.
 * `placeOff(key)`: that place is turned off on its own. `changed()`: what a page draws changed.
 */
export function createOwnPlaces({ environments, fetch: fetchImpl, local, tunnels = () => null, mine = () => null, home = () => null, seen, rows, account, switchedOn, placeOff = () => false,
  focused, changed, now = Date.now, startQuietMs = 0, log = () => {} }) {
  /** What each saved entry's place gave last, by the entry's id. */
  const held = new Map();
  let selfAt = -Infinity, selfAsking = null, self = null;
  let disk = null, loaded = false, scope = null, epoch = 0, reading = null;
  const neverAsked = now() - PLACES_EVERY_MS + startQuietMs;
  /** What the page was last told, as `said()` words it: a place that went offline only by time passing is told too. */
  let askedAt = neverAsked, told = "[]";

  const who = () => account() ?? "";
  const tell = () => { try { changed(); } catch {} };
  const file = () => (disk ??= (() => { try { return parseSeen(seen.read()); } catch { return parseSeen(null); } })());
  const save = () => { try { seen.write(disk); } catch (error) { log(`own places: could not keep what the places gave last (${error?.message ?? error})`); } };
  const nameOf = (entry) => String(entry.name ?? "").trim().slice(0, 80);
  const candidates = () => { const cloud = mine(); return environments().filter((entry) => handSaved(entry) && entry.origin !== cloud); };

  /** A place the person turned off: named, never asked, and listing no bots. */
  const turnedOff = (environmentId, last) => ({ key: ownPlaceKey(environmentId), environmentId, kind: last?.kind ?? "own-server", state: "offline", bots: [], sections: [], newBot: false,
    lastSeenAt: last?.lastSeenAt ?? null, failingSince: null, off: true });

  function forget() {
    epoch += 1;
    held.clear();
    loaded = false;
    reading = null;
    askedAt = neverAsked;
    told = "[]";
  }

  /** The rows the file keeps for this account, shown until each place answers. */
  function load() {
    if (loaded) return;
    loaded = true;
    const { pins, seen: all } = file(), mineSeen = all[who()] ?? {};
    for (const entry of candidates()) {
      const environmentId = pins[entry.id];
      if (!environmentId || held.has(entry.id)) continue;
      const key = ownPlaceKey(environmentId), last = mineSeen[key];
      if ([...held.values()].some((other) => other.key === key)) continue;
      if (placeOff(key)) { held.set(entry.id, { ...turnedOff(environmentId, last), name: nameOf(entry) }); continue; }
      // A place with nothing kept for this account lists once it proves again that it is theirs, not before.
      if (!last) continue;
      held.set(entry.id, { key, environmentId, kind: last.kind, name: nameOf(entry), state: "reconnecting", bots: last.bots.map((bot) => rowOfKept(bot, key)), sections: [], newBot: false,
        lastSeenAt: last.lastSeenAt, failingSince: null });
    }
  }

  function sameScope() {
    if (who() === scope) return;
    scope = who();
    forget();
  }

  /** Reads this computer's own identity from this computer's server, once. */
  function checkSelf() {
    if (self || selfAsking || now() - selfAt < SELF_EVERY_MS) return;
    selfAt = now();
    selfAsking = (async () => {
      // A server that does not answer just now (it is starting) is asked again later.
      try {
        const response = await local("/.well-known/openmausbot/environment", { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
        const id = response?.ok ? (await response.json())?.environmentId : null;
        self = typeof id === "string" && id ? id : null;
      } catch {}
      selfAsking = null;
      if (!self) return;
      tell();
      look();
    })();
  }

  const shownState = (place) => (place.state === "reconnecting" && place.failingSince !== null && now() - place.failingSince >= RECONNECTING_MS ? "offline" : place.state);

  const said = () => JSON.stringify([...held].map(([id, place]) => [id, place.key, place.kind, place.name, shownState(place), place.bots, place.sections, place.newBot, place.off === true]));

  /** One saved entry's server asked once: `drop` (never the person's own, or not the server it was), `skip` (it has not
   * proved it is theirs yet), or how it is doing now. */
  async function ask(entry, pin) {
    const last = held.get(entry.id) ?? null;
    const stay = (state) => ({ ...last, state, failingSince: null });
    const failing = () => (pin && last ? { ...last, state: "reconnecting", failingSince: last.failingSince ?? now() } : { skip: true });
    if (pin && placeOff(ownPlaceKey(pin))) return turnedOff(pin, last);
    if (entry.ssh) {
      const tunnel = tunnels()?.[entry.id]?.state;
      if (tunnel === "connecting") return pin && last ? stay("reconnecting") : { skip: true };
      if (tunnel !== "up") return failing();
    }
    const server = serverRequests(entry, fetchImpl), get = (route) => server.request("GET", route, { timeoutMs: TIMEOUT_MS }).then(answered);
    // Who answers there, asked with no sign-in: this window's goes only to the server pinned for that entry.
    let session, described;
    try { described = await fetchImpl(`${entry.origin}/.well-known/openmausbot/environment`, { redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } }).then(answered); } catch { return failing(); }
    const environmentId = described.ok && typeof described.body?.environmentId === "string" && ENVIRONMENT_ID.test(described.body.environmentId) ? described.body.environmentId : null;
    if (!environmentId) return failing();
    if (environmentId === self || (pin && environmentId !== pin)) return { drop: true };
    try { session = await get("/api/auth/session"); } catch { return failing(); }
    if (refused(session.status)) return pin && last ? stay("signed-out") : { skip: true };
    if (!session.ok) return failing();
    // Through an ssh tunnel a request without this window's sign-in can be answered as the server's own loopback: that
    // is not this window's sign-in, so nothing is read with it.
    if (session.body?.kind !== "session") return pin && last ? stay("signed-out") : { skip: true };
    if (session.body.own !== true || (typeof session.body.environmentId === "string" && session.body.environmentId !== environmentId)) return { drop: true };
    const key = ownPlaceKey(environmentId);
    const proven = { key, environmentId, kind: described.body.capabilities?.selfUpdate === "desktop-managed" ? "home-computer" : "own-server", lastSeenAt: last?.lastSeenAt ?? null,
      bots: last?.bots ?? [], sections: last?.sections ?? [], newBot: last?.newBot ?? false, failingSince: null, pinned: true };
    if (placeOff(key)) return { ...turnedOff(environmentId, proven), pinned: true };
    let list;
    try { list = await get(BOTS_ROUTE); } catch { return { ...proven, state: "reconnecting", failingSince: last?.failingSince ?? now() }; }
    if (refused(list.status)) return { ...proven, state: "signed-out" };
    if ([400, 404, 405].includes(list.status) || (list.ok && !(record(list.body) && Array.isArray(list.body.bots)))) return { ...proven, state: "outdated" };
    if (!list.ok) return { ...proven, state: "reconnecting", failingSince: last?.failingSince ?? now() };
    const listed = await rows(list.body, key, (route) => server.request("GET", route, { timeoutMs: TIMEOUT_MS, headers: { accept: AVATAR_ACCEPT } }), last?.avatarSources);
    return { ...proven, ...listed, state: "ready", lastSeenAt: now() };
  }

  /** What the file keeps for this account, from what the places gave: written when a place's bots changed, and now and
   * then for the time it was last seen. */
  function keep() {
    const data = file(), before = JSON.stringify(data), saved = new Set(candidates().map((entry) => entry.id));
    for (const id of Object.keys(data.pins)) if (!saved.has(id)) delete data.pins[id];
    const listed = {}, had = data.seen[who()] ?? {};
    for (const place of held.values()) {
      if (place.off) continue;
      const bots = place.bots.map(keptBot), old = had[place.key];
      const same = old && old.name === place.name && old.kind === place.kind && JSON.stringify(old.bots) === JSON.stringify(bots);
      listed[place.key] = same && (place.lastSeenAt ?? 0) - (old.lastSeenAt ?? 0) < SEEN_EVERY_MS ? old : { name: place.name, kind: place.kind, lastSeenAt: place.lastSeenAt, bots };
    }
    if (Object.keys(listed).length) data.seen[who()] = listed; else delete data.seen[who()];
    if (JSON.stringify(data) !== before) save();
  }

  async function readAll() {
    const mine = epoch, data = file(), taken = new Set(), jobs = [];
    load();
    const entries = candidates(), ids = new Set(entries.map((entry) => entry.id));
    for (const id of held.keys()) if (!ids.has(id)) held.delete(id);
    const results = await Promise.all(entries.map(async (entry) => {
      try { return [entry, await ask(entry, data.pins[entry.id] ?? null)]; } catch (error) { log(`own places: ${error?.message ?? error}`); return [entry, { skip: true }]; }
    }));
    if (mine !== epoch || !on()) return;
    for (const [entry, result] of results) {
      // Two saved addresses of one server: the first one saved is its place.
      if (result.skip) continue;
      if (!result.drop && taken.has(result.key)) { held.delete(entry.id); continue; }
      if (result.drop) {
        const gone = held.get(entry.id) ?? (data.pins[entry.id] ? { key: ownPlaceKey(data.pins[entry.id]) } : null);
        held.delete(entry.id);
        if (gone && ![...held.values()].some((other) => other.key === gone.key)) for (const places of Object.values(data.seen)) delete places[gone.key];
        continue;
      }
      taken.add(result.key);
      const { pinned, loadAvatars, ...place } = result;
      if (pinned && !data.pins[entry.id]) data.pins[entry.id] = place.environmentId;
      const stored = { ...place, name: nameOf(entry) };
      held.set(entry.id, stored);
      if (loadAvatars) jobs.push([entry.id, stored, loadAvatars]);
    }
    keep();
    const next = said();
    if (next !== told) { told = next; tell(); }
    for (const [id, stored, loadAvatars] of jobs) {
      const alive = () => mine === epoch && on() && held.get(id) === stored;
      void loadAvatars(alive).then((updated) => {
        if (!updated || !alive()) return;
        held.set(id, { ...stored, ...updated });
        const after = said();
        if (after === told) return;
        told = after;
        tell();
      }).catch((error) => log(`own places: ${error?.message ?? error}`));
    }
  }

  /** On: the person's switch is on. */
  function on() { return switchedOn(); }

  /** Asks each place again when it is due: at most once a minute, and never while the person is not using the window
   * or the switch is off. */
  function look() {
    if (!switchedOn()) { if (held.size || loaded) forget(); return; }
    checkSelf();
    if (!self) return;
    sameScope();
    load();
    if (reading || !focused() || now() - askedAt < PLACES_EVERY_MS) return;
    askedAt = now();
    const mine = epoch;
    const work = readAll().catch((error) => log(`own places: ${error?.message ?? error}`)).finally(() => { if (mine === epoch && reading === work) reading = null; });
    reading = work;
  }

  return {
    on,
    look,
    /** Asks every place now, outside the minute's pacing, after any read under way: a bot was just made at one. */
    async again() {
      if (!on() || !self) return;
      sameScope();
      load();
      if (reading) await reading;
      askedAt = now();
      const mine = epoch;
      const work = readAll().catch((error) => log(`own places: ${error?.message ?? error}`)).finally(() => { if (mine === epoch && reading === work) reading = null; });
      reading = work;
      await work;
    },
    /** The places as a page draws them, in the saved order; null while off. Never an address or a saved entry's id. */
    places() {
      if (!on() || !self) return null;
      sameScope();
      load();
      const homeId = home()?.id ?? null;
      return candidates().map((entry) => entry.id).filter((id) => held.has(id)).map((id) => {
        const place = held.get(id);
        return { key: place.key, kind: place.kind, name: place.name, environmentId: place.environmentId, state: shownState(place),
          lastSeenAt: place.lastSeenAt, bots: place.bots, sections: place.sections, newBot: place.newBot, ...(place.off ? { off: true } : {}), ...(id === homeId ? { home: true } : {}) };
      });
    },
    /** Main's own: the listed place with that key, with its address and the saved entry it is; null for a key main does
     * not list now, or one turned off. */
    place(key) {
      if (!on()) return null;
      const found = [...held].find(([, place]) => place.key === key && !place.off);
      const entry = found ? candidates().find((candidate) => candidate.id === found[0]) : null;
      return entry ? { id: entry.id, origin: entry.origin, name: found[1].name, environmentId: found[1].environmentId, state: shownState(found[1]) } : null;
    },
    /** The row main listed for that bot of that place, or null: a page may only name such an id. */
    row(key, botId) {
      if (!on()) return null;
      return [...held.values()].find((place) => place.key === key && !place.off)?.bots.find((bot) => bot.id === botId) ?? null;
    },
    /** Whether `key` is a place this app has pinned: one the person may turn off or on. */
    knows: (key) => Object.values(file().pins).some((environmentId) => ownPlaceKey(environmentId) === key),
    /** The person turned their switch off: the rows kept for this account go, in memory and in the file. */
    switchedOff() {
      forget();
      const data = file();
      if (!data.seen[who()]) return;
      delete data.seen[who()];
      save();
    },
    forget,
    /** A read under way, for a test to wait on. */
    settled: () => reading ?? selfAsking ?? Promise.resolve(),
    close: forget,
  };
}

/** The file in the desktop app's own folder: read, and written whole, readable by this person only. */
export function placesSeenFile(file, fs = nodeFs) {
  return {
    read: () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error?.code === "ENOENT") return null; throw error; } },
    write: (value) => { const temporary = `${file}.${process.pid}.tmp`; fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, file); },
  };
}
