// Main's side of each server of the person's own linking My Cloud itself (server/routes/bot-link.ts `DIAL_PATH`), so the
// bots of that server and My Cloud's hand each other work with this computer closed: each server asks My Cloud, and
// nothing between them goes through this computer. Behind the same flags and switch as the server links
// (own-server-links.mjs): a server is asked to link My Cloud once this computer's own link to it holds (the one list
// proved it the person's own, it reads the link's level, its tunnel is up), while My Cloud is signed in and awake.
//
// Security:
// - Main brokers the pairing: over the person's own sign-in at My Cloud it gets a one-time pairing for that one server,
//   which pairs it once, as a server, within minutes, and does nothing else; it hands that to the server over this
//   window's sign-in there. The server never gets the person's My Cloud sign-in, the Admin's word or code, or this
//   window's sign-in; main never sees the link's own sign-in, which My Cloud gives the server directly.
// - My Cloud records it as a server, so the work it sends runs confined there unless the person lets it run commands.
// - Each place is asked who it is with no sign-in before anything else goes there: the server must answer with the
//   identity this computer's link to it holds and say it links My Cloud this way; My Cloud must say it makes one-time
//   pairings (a version that also confines work from servers).
// - A Cloud that sleeps is never started for this: main asks it, and passes the Admin's word on, only once the Admin
//   said just now that it is awake.
// - The servers main brokered are written down, so that a link it must end (switch or flag off, signed out, another
//   account or Cloud, the server no longer the person's own) is ended at My Cloud too, even when the server can't be
//   reached, and after the app starts again.
// - With the flags off nothing here asks anything, unless a link it brokered while they were on is to be ended.
import { BACKGROUND_HEADERS } from "./cloud-power.mjs";

const IDENTITY = "/.well-known/openmausbot/environment";
const PAIR = "/api/bot-link/pair";
const DIAL = "/api/bot-link/dial";
/** A server or a Cloud that refused is asked again after this long (or when the switch is turned on again). */
export const MESH_RETRY_MS = 6 * 60 * 60_000;
/** One on a version that does not do this yet is asked again once a day. */
export const MESH_OUTDATED_MS = 24 * 60 * 60_000;
/** One that did not answer is asked again after this long. */
export const MESH_UNREACHED_MS = 5 * 60_000;
/** How long main keeps trying to end a brokered link it could not end. My Cloud ends such a link itself only once its
 * server has not used it for as long; one still in use stays there until the person ends it at My Cloud. */
export const MESH_FORGET_MS = 30 * 24 * 60 * 60_000;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const request = { cache: "no-store", redirect: "error" };

/**
 * @param {{
 *   fetch: typeof fetch,
 *   file?: { read(): unknown, write(value: unknown): void } | null,
 *   log?(line: string): void,
 *   now?(): number,
 * }} deps `fetch`: this window's own requests, with its sign-ins (My Cloud's and each server's). `file`: the servers main
 * brokered, kept in the app's own folder.
 */
export function createServerCloudLinks({ fetch: fetchImpl, file = null, log = () => {}, now = Date.now }) {
  /** When each server, by its identity, may be asked again; and My Cloud, by its address. */
  const retryAt = new Map();
  const read = () => {
    try { const kept = file?.read(); if (record(kept) && kept.v === 1 && record(kept.servers)) return Object.fromEntries(Object.entries(kept.servers).filter(([, one]) => record(one) && typeof one.cloud === "string")); } catch {}
    return {};
  };
  let brokered = read();
  /** What each server said last of its link to My Cloud, and why main's last try did not link it, by its identity: for
   * Settings, and for the Cloud's identity there. Read on main's own looks only. */
  const seen = new Map();
  const saw = (id, patch) => { seen.set(id, { ...seen.get(id), ...patch }); };
  const keep = () => { try { file?.write({ v: 1, servers: brokered }); } catch (error) { log(`bot link: what was asked of servers was not written down (${error?.message ?? error})`); } };
  const noted = (id, value) => { brokered = { ...brokered }; if (value) brokered[id] = value; else delete brokered[id]; keep(); };

  /** Who answers at `origin`, asked with no sign-in of any kind; null when it does not say. */
  async function identity(origin) {
    try {
      const response = await fetchImpl(`${origin}${IDENTITY}`, { ...request, credentials: "omit", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", ...BACKGROUND_HEADERS } });
      const body = await response.json().catch(() => null);
      if (!response.ok || !record(body) || typeof body.environmentId !== "string" || !body.environmentId) return null;
      return { environmentId: body.environmentId, label: typeof body.label === "string" ? body.label : "", capabilities: record(body.capabilities) ? body.capabilities : {} };
    } catch { return null; }
  }
  /** One request to a server over this window's sign-in there; its answer's body, or null. Security: never while its
   * SSH tunnel is not up, when anything may listen on that port. */
  async function atServer(server, method, payload) {
    const { origin } = server;
    if (server.up?.() === false) return { status: 0, body: null };
    try {
      const response = await fetchImpl(`${origin}${DIAL}`, { ...request, method, credentials: "include", signal: AbortSignal.timeout(45_000),
        headers: { accept: "application/json", origin, ...BACKGROUND_HEADERS, ...(payload === undefined ? {} : { "content-type": "application/json" }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      const body = await response.json().catch(() => null);
      return { status: response.status, body: record(body) ? body : null };
    } catch { return { status: 0, body: null }; }
  }
  /** My Cloud forgets that server's link and ends its sign-in, over the person's own sign-in there. */
  const forget = (cloud, serverId) => fetchImpl(`${cloud}${PAIR}?${new URLSearchParams({ computer: serverId })}`, { ...request, method: "DELETE", credentials: "include", signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json", origin: cloud, ...BACKGROUND_HEADERS } }).then((response) => { void response.body?.cancel(); return response.ok; }, () => false);

  /** The server at `server.origin` is the one linked, and links My Cloud this way: asked with no sign-in. */
  async function proven(server) {
    const there = await identity(server.origin);
    if (!there || there.environmentId !== server.environmentId) return { error: "unreached", retry: MESH_UNREACHED_MS };
    if (!(Number(there.capabilities.botLinkDial) >= 1)) return { error: "server-outdated", retry: MESH_OUTDATED_MS };
    return null;
  }

  /** Ends one brokered link: at the server when it is linked and answers as itself, and at My Cloud when that is the
   * same Cloud and account the person is signed in to now and it is awake. Kept to try again until both are done. */
  async function end(id, why, { mine, servers, awake }) {
    const kept = brokered[id];
    if (!kept) return;
    log(`bot link: a server's link to My Cloud ends (${why})`);
    const server = servers.find((one) => one.environmentId === id);
    if (server && !kept.serverTold && !(await proven(server))) {
      const ended = await atServer(server, "PUT", { on: false });
      if (ended.status === 200) noted(id, { ...kept, serverTold: true });
    }
    const sameCloud = mine.origin === kept.cloud && !mine.signedOut && !(mine.account && kept.account && mine.account !== kept.account);
    if (sameCloud && !mine.asleep && await awake() !== null && await forget(kept.cloud, id)) { noted(id, null); return; }
    if (now() - (kept.at ?? 0) > MESH_FORGET_MS) noted(id, null);
  }

  /** Has `server` link My Cloud, as main brokers it. Answers why not, or null. */
  async function pair(server, mine, cloudName) {
    const off = await proven(server);
    if (off) return off;
    const cloud = await identity(mine.origin);
    if (!cloud) return { error: "cloud-unreached", retry: MESH_UNREACHED_MS };
    if (!(Number(cloud.capabilities.botLinkInvite) >= 1)) return { error: "cloud-outdated", retry: MESH_OUTDATED_MS };
    let invited;
    try {
      const response = await fetchImpl(`${mine.origin}${PAIR}`, { ...request, method: "POST", credentials: "include", signal: AbortSignal.timeout(30_000),
        headers: { accept: "application/json", "content-type": "application/json", origin: mine.origin, ...BACKGROUND_HEADERS },
        body: JSON.stringify({ computer: { id: server.environmentId, name: String(server.name || "Server").slice(0, 120) }, name: String(cloudName).slice(0, 120), kind: "server", invite: true }) });
      invited = await response.json().catch(() => null);
      if (!response.ok || typeof invited?.invite !== "string" || !record(invited.place)) return { error: response.status === 404 || response.status === 400 ? "cloud-outdated" : "cloud-refused", retry: response.status === 404 || response.status === 400 ? MESH_OUTDATED_MS : MESH_RETRY_MS };
    } catch { return { error: "cloud-unreached", retry: MESH_UNREACHED_MS }; }
    if (invited.place.id !== cloud.environmentId) return { error: "cloud-refused", retry: MESH_RETRY_MS };
    // Written down before the server is asked, so a link it makes is ended at My Cloud whatever happens next.
    noted(server.environmentId, { cloud: mine.origin, ...(mine.account ? { account: mine.account } : {}), at: now() });
    const dialed = await atServer(server, "PUT", { on: true, origin: mine.origin, invite: invited.invite, name: String(server.name || "Server").slice(0, 120),
      cloud: { id: cloud.environmentId, name: String(invited.place.name ?? cloudName).slice(0, 120) }, ...(mine.account ? { account: mine.account } : {}) });
    if (dialed.status === 200 && dialed.body?.on === true && dialed.body.origin === mine.origin) return null;
    // Whatever the server did with it, My Cloud ends that pairing.
    if (await forget(mine.origin, server.environmentId)) noted(server.environmentId, null);
    return { error: dialed.status === 0 ? "unreached" : dialed.status === 404 ? "server-outdated" : "server-refused", retry: dialed.status === 0 ? MESH_UNREACHED_MS : dialed.status === 404 ? MESH_OUTDATED_MS : MESH_RETRY_MS };
  }

  /**
   * Brings each server's link to My Cloud in line with everything above.
   * @param {{
   *   on: boolean | null,
   *   servers: Array<{ key: string, environmentId: string, origin: string, name: string, up?(): boolean }>,
   *   linkedBefore?: Array<{ key: string, environmentId: string, origin: string, name: string, up?(): boolean }>,
   *   mine: { origin: string | null, account: string | null, asleep: boolean, signedOut?: boolean },
   *   cloudName: string,
   *   heardAt: number | null,
   *   awake(after?: number): Promise<number | null>,
   *   justOn?: boolean,
   * }} input `on`: the flags and the switch let servers link My Cloud now (null: not known just now, left as it is).
   * `servers`: the servers this computer's own link to holds now and asks; `linkedBefore`, those it held before this look,
   * where a link that ended since is still ended. `mine`: My Cloud as the person has it now.
   * `heardAt`: when main first heard the Admin say it sleeps (this computer's clock), or null. `awake(after)`: when the
   * Admin said just now, after `after`, that it is awake, else null.
   */
  async function reconcile({ on, servers, linkedBefore = [], mine, cloudName, heardAt, awake, justOn = false }) {
    if (justOn) retryAt.clear();
    // A server whose link from here just ended is still where its own link to My Cloud is ended.
    const context = { mine, servers: [...servers, ...linkedBefore.filter((one) => !servers.some((each) => each.environmentId === one.environmentId))], awake };
    // Not known just now: only a link brokered for a server no longer linked here is ended.
    if (on === null) { for (const id of Object.keys(brokered)) if (!servers.some((one) => one.environmentId === id)) await end(id, "that server is no longer linked here", context); return; }
    if (!on || !mine.origin || mine.signedOut) {
      seen.clear();
      for (const id of Object.keys(brokered)) await end(id, on ? "My Cloud is signed out" : "the switch or the flag is off", context);
      return;
    }
    for (const id of seen.keys()) if (!servers.some((one) => one.environmentId === id)) seen.delete(id);
    // Brokered for a server no longer linked here, or for another Cloud or account.
    for (const [id, kept] of Object.entries(brokered)) {
      if (!servers.some((one) => one.environmentId === id)) await end(id, "that server is no longer linked here", context);
      else if (kept.cloud !== mine.origin || (mine.account && kept.account && kept.account !== mine.account)) await end(id, "My Cloud is another one now", context);
    }
    for (const server of servers) {
      if (now() < (retryAt.get(server.environmentId) ?? -Infinity)) continue;
      const off = await proven(server);
      if (off) { retryAt.set(server.environmentId, now() + off.retry); saw(server.environmentId, { why: off.error }); continue; }
      const state = (await atServer(server, "GET")).body;
      if (!state) { retryAt.set(server.environmentId, now() + MESH_UNREACHED_MS); saw(server.environmentId, { why: "unreached" }); continue; }
      const theirs = state.on === true && state.origin === mine.origin && !(mine.account && state.account && state.account !== mine.account);
      saw(server.environmentId, theirs ? { on: true, online: state.online === true, asleep: state.asleep === true, needsPairing: state.needsPairing === true, cloud: typeof state.place?.id === "string" ? state.place.id : null, ...(state.needsPairing ? {} : { why: undefined }) }
        : { on: false, online: false, asleep: false, needsPairing: false, cloud: null });
      if (state.on === true && !theirs) { await atServer(server, "PUT", { on: false }); continue; }
      if (theirs && !state.needsPairing) {
        if (!brokered[server.environmentId]) noted(server.environmentId, { cloud: mine.origin, ...(mine.account ? { account: mine.account } : {}), at: now() });
        await words(server, state, mine, heardAt, awake);
        continue;
      }
      // Asked of My Cloud only while the Admin says just now that it is awake.
      if (mine.asleep || await awake() === null) continue;
      let refused;
      try { refused = await pair(server, mine, cloudName); } catch (error) { refused = { error: error?.message ?? String(error), retry: MESH_UNREACHED_MS }; }
      if (!refused) { retryAt.delete(server.environmentId); saw(server.environmentId, { why: undefined }); continue; }
      if (refused.retry > 0) retryAt.set(server.environmentId, now() + refused.retry);
      saw(server.environmentId, { why: refused.error });
      log(`bot link: a server of your own does not link My Cloud (${refused.error})`);
    }
  }

  /** The Admin's word on My Cloud's sleep, passed on as how long ago main heard it, for as long as the server's link
   * disagrees with it. Never an "asleep" older than the Cloud's last answer there, nor an "awake" from before it parked. */
  async function words(server, state, mine, heardAt, awake) {
    const at = now(), answered = Number.isFinite(state.answeredMsAgo) ? at - state.answeredMsAgo : -Infinity;
    if (mine.asleep && !state.asleep) {
      if (heardAt !== null && answered < heardAt) await atServer(server, "PUT", { cloud: "asleep", origin: mine.origin, heardMsAgo: Math.max(0, at - heardAt) });
    } else if (!mine.asleep && state.asleep) {
      const heard = await awake(Number.isFinite(state.parkedMsAgo) ? at - state.parkedMsAgo : -Infinity);
      if (heard !== null) await atServer(server, "PUT", { cloud: "awake", origin: mine.origin, heardMsAgo: Math.max(0, now() - heard) });
    }
  }

  return {
    reconcile,
    /** What a server said last of its link to My Cloud (`on`, `online`, `asleep`, `needsPairing`, and `cloud`, the
     * identity of the Cloud it links), and `why` main's last try did not link it; null while it was never asked. */
    status: (id) => { const one = seen.get(id); return one ? { on: false, online: false, asleep: false, needsPairing: false, cloud: null, ...one } : null; },
    said: () => JSON.stringify([...seen]),
    /** Servers main brokered a link to My Cloud for, by identity, that are not ended yet. */
    brokered: () => Object.keys(brokered),
  };
}
