// Main's side of the links between this computer and each server of the person's own (server/bot-link/link.ts), beside
// its link to My Cloud (bot-link-main.mjs), behind `features.placesWorkTogether` on this computer's server. A server is
// linked once the one list (own-places.mjs) lists it as the person's own and ready, while the switch for their places is
// on and that server is not turned off on its own. Main pairs there over this window's sign-in and hands what it gets to
// this computer's server, which asks that server from then on, window open or closed. Main ends a link when any of that
// stops holding: the place is turned off or no longer listed (it is not theirs alone any more, or another server answers
// at its address), the switch or the flag is off, or the link itself saw another place answer.
//
// Security:
// - A server is asked who it is with no sign-in before anything with this window's sign-in, or the link's, goes there; it
//   must answer with the identity the one list proved and pinned, the one computer lending recorded for it if it lent it
//   anything, and say its version links (`capabilities.botLink` 3 or more).
// - It is paired as what it is: this computer says it is a computer there, and its own server records it as a server
//   (an absent kind would read as a computer, whose work runs at the bot's own level).
// - A server set up over ssh is linked, and asked, only while its tunnel is up; the moment the tunnels say it is not,
//   this computer's server is told to send nothing more there. It asks again only after main read, through the tunnel
//   and with no sign-in, that the server there is the one linked.
// - An ended link says nothing at that address over the link's own sign-in (server/routes/bot-link.ts): main tells the
//   server itself, over this window's sign-in, and only once it answered with no sign-in as the one linked.
// - With the flag off nothing here asks any server anything, or sends this computer's server anything new; the one
//   exception is a link made while it was on, which is ended and its server told as above.
import { BACKGROUND_HEADERS } from "./cloud-power.mjs";

const PAIR = "/api/bot-link/pair";
const IDENTITY = "/.well-known/openmausbot/environment";
/** The flag is read from this computer's server this often. */
const FLAG_EVERY_MS = 60_000;
/** A server that refused the pairing is asked again after this long (or when the switch or the flag is turned on again). */
export const SERVER_RETRY_MS = 6 * 60 * 60_000;
/** A server on a version that does not link yet is asked again once a day. */
export const SERVER_OUTDATED_MS = 24 * 60 * 60_000;
/** A server that did not answer is asked again after this long. */
export const SERVER_UNREACHED_MS = 5 * 60_000;
/** The level of the link a server's version must read: each link with its own side, and incoming work confined by its source. */
const LINK_LEVEL = 3;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keyOf = (link) => `s${link.key}`;

/**
 * @param {{
 *   localRequest(route: string, init?: RequestInit): Promise<Response>,
 *   local(method: string, payload?: unknown): Promise<any>,
 *   computer(): Promise<{ id: string, name: string } | null>,
 *   own(): { places(): any[] | null, place(key: string): { id: string, origin: string, name: string, environmentId: string } | null } | null,
 *   environments(): any[],
 *   tunnels?(): Record<string, { state: string }> | null,
 *   lentAs?(entryId: string): string | null,
 *   fetch: typeof fetch,
 *   look?(): void,
 *   log?(line: string): void,
 *   now?(): number,
 * }} deps `localRequest`: this computer's server, as its owner. `local`: its link switch, as bot-link-main.mjs asks it.
 * `computer()`: this computer's server's identity and name. `own()`: the one list's places (own-places.mjs), null while
 * there is none. `environments()`: the saved places. `tunnels()`: each ssh tunnel's state by saved entry. `lentAs(id)`:
 * the identity computer lending recorded for that saved server, if it lent it anything. `fetch`: this window's own
 * requests, with its sign-ins. `look()`: asks for a look soon (a tunnel came up).
 */
export function createOwnServerLinks({ localRequest, local, computer, own, environments, tunnels = () => null, lentAs = () => null, fetch: fetchImpl, look = () => {}, log = () => {}, now = Date.now }) {
  let flag = null, flagAt = -Infinity, flagWas = null, listOn = null;
  /** The server links as this computer's server last told them. */
  let known = [];
  /** Keys the one list listed in this run: one it stops listing is no longer the person's own, or no longer the same. */
  const listed = new Set();
  /** When each place may be paired again, by its key. */
  const retryAt = new Map();
  /** Tunnels this side already said are down, by the link's key: said once, not every time the tunnels change. */
  const saidDown = new Set();
  /** The servers whose link held at the last look, listed, ready and asked now: the ones that may link My Cloud too. */
  let ready = [];
  /** Why each place's last pairing did not link it, by its key, until one does. */
  const refusedAs = new Map();

  async function flagOn() {
    if (now() - flagAt < FLAG_EVERY_MS) return flag;
    flagAt = now();
    try {
      const response = await localRequest("/api/config", { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
      if (response?.ok) { const config = await response.json(); if (record(config)) { flag = config.features?.placesWorkTogether === true; listOn = config.features?.allPlaces === true; } }
    } catch {}
    // Turned on again: every server is asked again now.
    if (flag === true && flagWas === false) retryAt.clear();
    flagWas = flag;
    return flag;
  }

  /** Who the server at `origin` says it is, asked with no sign-in of any kind; null when it does not say. */
  async function identity(origin) {
    try {
      const response = await fetchImpl(`${origin}${IDENTITY}`, { redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
      const body = await response.json().catch(() => null);
      if (!response.ok || !record(body) || typeof body.environmentId !== "string" || !body.environmentId) return null;
      return { environmentId: body.environmentId, botLink: Number(body.capabilities?.botLink) || 0 };
    } catch { return null; }
  }

  const entryOf = (id) => environments().find((entry) => entry?.id === id) ?? null;
  /** The saved entry a link asks: the one at its address, set up over ssh when the link goes through a tunnel. */
  const entryAt = (link) => environments().find((entry) => entry?.origin === link.origin && Boolean(entry.ssh) === (link.via === "tunnel")) ?? null;
  const tunnelUp = (entry) => !entry?.ssh || tunnels()?.[entry.id]?.state === "up";

  /** One link ends on this computer at once, with nothing said at that address; then main tells that server itself, over
   * this window's sign-in, once it answered with no sign-in as the one linked. */
  async function end(link, why, { tell = true } = {}) {
    log(`bot link: the link to a server of your own ended (${why})`);
    saidDown.delete(link.key);
    await local("PUT", { on: false, peer: keyOf(link) });
    known = known.filter((one) => one.key !== link.key);
    if (!tell || link.changed) return;
    const entry = entryAt(link), me = await computer().catch(() => null);
    if (!entry || !me || !tunnelUp(entry)) return;
    const there = await identity(link.origin);
    if (there?.environmentId !== link.environmentId) return;
    await fetchImpl(`${link.origin}${PAIR}?${new URLSearchParams({ computer: me.id })}`, { method: "DELETE", credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json", origin: link.origin, ...BACKGROUND_HEADERS } }).then((response) => response.body?.cancel(), () => {});
  }

  /** Pairs at one listed server, and hands the link to this computer's server. Answers why not, or null. */
  async function pair(place, entry) {
    const me = await computer().catch(() => null);
    if (!me) return { error: "no-server", retry: SERVER_UNREACHED_MS };
    const there = await identity(entry.origin);
    if (!there) return { error: "unreached", retry: SERVER_UNREACHED_MS };
    const lent = lentAs(entry.id);
    if (there.environmentId !== place.environmentId || (typeof lent === "string" && lent !== place.environmentId)) return { error: "other-server", retry: SERVER_RETRY_MS };
    if (there.botLink < LINK_LEVEL) return { error: "outdated", retry: SERVER_OUTDATED_MS };
    // The tunnel may have dropped while it was asked.
    if (!tunnelUp(entry)) return { error: "tunnel-down", retry: 0 };
    let response;
    try {
      response = await fetchImpl(`${entry.origin}${PAIR}`, { method: "POST", credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { accept: "application/json", "content-type": "application/json", origin: entry.origin, ...BACKGROUND_HEADERS },
        body: JSON.stringify({ computer: me, name: String(place.name || entry.name || "Server").slice(0, 120), kind: "computer" }) });
    } catch { return { error: "unreached", retry: SERVER_UNREACHED_MS }; }
    const paired = await response.json().catch(() => null);
    if (!response.ok || typeof paired?.token !== "string" || !record(paired.place)) return { error: response.status === 404 ? "outdated" : "refused", retry: response.status === 404 ? SERVER_OUTDATED_MS : SERVER_RETRY_MS };
    const forget = () => fetchImpl(`${entry.origin}${PAIR}?${new URLSearchParams({ computer: me.id })}`, { method: "DELETE", credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json", origin: entry.origin, ...BACKGROUND_HEADERS } }).then((answer) => answer.body?.cancel(), () => {});
    if (paired.place.id !== place.environmentId || !tunnelUp(entry)) { await forget(); return { error: "other-server", retry: SERVER_RETRY_MS }; }
    try {
      await local("PUT", { on: true, kind: "server", origin: entry.origin, token: paired.token, name: me.name, peer: { id: paired.place.id, name: String(paired.place.name ?? place.name).slice(0, 120) },
        environmentId: place.environmentId, ...(entry.ssh ? { via: "tunnel" } : {}) });
    } catch (error) {
      // The sign-in that server just made has no keeper: it is ended, not left behind.
      await forget();
      log(`bot link: this computer's server did not take the link to a server of your own (${error?.message ?? error})`);
      return { error: "no-server", retry: SERVER_UNREACHED_MS };
    }
    // Known at once, so a tunnel that drops before the next look holds it.
    known = [...known.filter((one) => one.key !== place.key.slice(1)), { key: place.key.slice(1), role: "dialer", kind: "server", origin: entry.origin, environmentId: place.environmentId, ...(entry.ssh ? { via: "tunnel", held: false } : {}) }];
    return null;
  }

  const serverLinks = (state) => (state?.on && Array.isArray(state.links) ? state.links : []).filter((link) => record(link) && link.role === "dialer" && link.kind === "server" && typeof link.key === "string");

  /** Brings every server link in line with the flag, the switch, the one list and the tunnels. `off`: the switch is off. */
  async function reconcile(state, { off = false } = {}) {
    known = serverLinks(state);
    ready = [];
    // The switch off ends every link, whatever the flag reads.
    if (off) { for (const link of known) await end(link, "the switch is off"); return; }
    const list = own();
    const places = list?.places?.() ?? null;
    // Nothing linked and no server listed: nothing to ask, not even the flag.
    if (!known.length && !(places ?? []).some((place) => place?.kind === "own-server" && !place.off)) return;
    const on = await flagOn();
    // Unknown (this computer's server did not answer just now): left as it is.
    if (on === null) return;
    if (!on) { for (const link of known) await end(link, "the flag is off"); return; }
    // The one list is what proves a server is the person's own: with its flag off, nothing it proved still holds.
    if (listOn === false) { for (const link of known) await end(link, "the list of places is off"); return; }
    if (Array.isArray(places)) for (const place of places) if (typeof place?.key === "string") listed.add(place.key);
    const byKey = new Map((places ?? []).map((place) => [place.key, place]));
    const linkedKeys = new Set();
    for (const link of known) {
      const key = keyOf(link), place = byKey.get(key);
      linkedKeys.add(key);
      // The link saw another place answer at its address: nothing is said there, and the one list decides again.
      if (link.changed) { await end(link, "another server answers at its address", { tell: false }); retryAt.set(key, now() + SERVER_RETRY_MS); continue; }
      // Not known yet in this run (the list is still being read): left as it is.
      if (!places) continue;
      // No longer listed in this run, or its saved entry is gone (forgotten while the app was closed).
      if (!place) { if (listed.has(key) || !entryAt(link)) await end(link, "it is no longer listed as yours"); continue; }
      if (place.off) { await end(link, "it is turned off"); continue; }
      const at = list.place(key), entry = at ? entryOf(at.id) : null;
      if (!entry || entry.origin !== link.origin || link.environmentId !== place.environmentId || Boolean(entry.ssh) !== (link.via === "tunnel")) { await end(link, "its address or identity changed"); continue; }
      const lent = lentAs(entry.id);
      if (typeof lent === "string" && lent !== link.environmentId) { await end(link, "computer lending knows it as another server", { tell: false }); continue; }
      if (entry.ssh) {
        if (!tunnelUp(entry)) { if (!link.held) await hold(link); continue; }
        if (link.held) {
          const there = await identity(link.origin);
          if (there?.environmentId === link.environmentId && tunnelUp(entry)) { saidDown.delete(link.key); await local("PUT", { tunnel: "up", peer: key }); }
          continue;
        }
      }
      if (link.needsPairing && place.state === "ready" && now() >= (retryAt.get(key) ?? -Infinity)) await tryPair(place, entry);
      else if (!link.needsPairing && place.state === "ready") ready.push({ key, environmentId: link.environmentId, origin: link.origin, name: String(place.name ?? ""), up: () => tunnelUp(entryAt(link)) });
    }
    if (!places) return;
    for (const place of places) {
      if (place.kind !== "own-server" || place.off || place.home || place.state !== "ready" || linkedKeys.has(place.key) || now() < (retryAt.get(place.key) ?? -Infinity)) continue;
      const at = list.place(place.key), entry = at ? entryOf(at.id) : null;
      if (!entry || !tunnelUp(entry)) continue;
      await tryPair(place, entry);
    }
  }

  async function tryPair(place, entry) {
    let refused;
    try { refused = await pair(place, entry); } catch (error) { refused = { error: error?.message ?? String(error), retry: SERVER_UNREACHED_MS }; }
    if (!refused) { retryAt.delete(place.key); refusedAs.delete(place.key); return; }
    if (refused.retry > 0) retryAt.set(place.key, now() + refused.retry);
    refusedAs.set(place.key, refused.error);
    log(`bot link: a server of your own is not linked (${refused.error})`);
  }

  async function hold(link) {
    if (saidDown.has(link.key)) return;
    saidDown.add(link.key);
    try { await local("PUT", { tunnel: "down", peer: keyOf(link) }); } catch (error) { saidDown.delete(link.key); log(`bot link: ${error?.message ?? error}`); }
  }

  return {
    reconcile,
    /** The tunnels changed: a link whose tunnel is not up stops asking at once; one that came up is looked at soon. */
    tunnels(view) {
      let came = false;
      for (const link of known) {
        if (link.via !== "tunnel") continue;
        const entry = entryAt(link), up = Boolean(entry) && record(view) && view[entry.id]?.state === "up";
        if (!up) void hold(link);
        else if (link.held || saidDown.has(link.key)) came = true;
      }
      if (came) look();
    },
    /** The person turned the switch on again: every server is asked again now. */
    retryNow() { retryAt.clear(); },
    /** How many server links this computer's server held at the last look, less those ended since. */
    linked: () => known.length,
    /** The servers whose link held at the last look and asks them now (server-cloud-links.mjs). */
    ready: () => ready.filter((one) => known.some((link) => keyOf(link) === one.key)),
    /** How a listed server's link stands, by its place key, for Settings to say: `linked`, `held` (its SSH tunnel is
     * down), `pairing` (asked again soon), or why the last pairing did not link it (`outdated`, `refused`, `unreached`,
     * `other-server`, `tunnel-down`, `no-server`); null while it was never asked. Never an address or a sign-in. */
    status(key) {
      const link = known.find((one) => keyOf(one) === key);
      if (link) return link.held ? "held" : link.needsPairing ? refusedAs.get(key) ?? "pairing" : "linked";
      return refusedAs.get(key) ?? null;
    },
    /** Every status above at once, to tell when one changed. */
    said: () => JSON.stringify([known.map((link) => [link.key, link.held === true, link.needsPairing === true]), [...refusedAs]]),
    /** The flags as last read: `on` placesWorkTogether, `list` allPlaces; null until read. */
    flags: () => ({ on: flag, list: listOn }),
  };
}
