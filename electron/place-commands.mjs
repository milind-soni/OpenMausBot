// Settings' switches for which of the person's places may run commands on another (server/routes/bot-link.ts
// `COMMANDS_PATH`), between My Cloud and each server of theirs that links it: "Let My Cloud run commands on {server}",
// kept on that server, and "Let {server} run commands on My Cloud", kept on My Cloud. Each is read and set over this
// window's own sign-in at the place that keeps it, and only when Settings asks.
//
// Security:
// - Only between places main linked itself: a server this computer's link to holds now and that said it links My Cloud,
//   and the My Cloud the person is signed in to. The page names places by their keys; main picks the place, and the key
//   the grant is kept under, from the identities it proved, never from the page.
// - A server is asked who it is with no sign-in first (it must answer as the one linked, and say it keeps these), and
//   only while its SSH tunnel is up.
// - My Cloud is never woken for this: while it sleeps its switches say so, and are neither read nor set.
// - Nothing here turns one on by itself: only the person, in Settings, after the one sentence there says what it allows.
import { placeKey } from "./bot-link-address.mjs";
import { BACKGROUND_HEADERS } from "./cloud-power.mjs";

const IDENTITY = "/.well-known/openmausbot/environment";
const COMMANDS = "/api/bot-link/commands";
const KEY = /^s[0-9a-f]{8}$/u;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const request = { cache: "no-store", redirect: "error" };

/**
 * @param {{
 *   fetch: typeof fetch,
 *   servers(): Array<{ key: string, environmentId: string, origin: string, up?(): boolean }>,
 *   cloudOf(environmentId: string): { on: boolean, cloud: string | null } | null,
 *   cloud(): { origin: string | null, asleep: boolean, signedOut?: boolean },
 *   awake(): Promise<boolean>,
 *   cloudId(): string | null,
 *   log?(line: string): void,
 *   now?(): number,
 * }} deps `fetch`: this window's own requests, with its sign-ins. `servers()`: the servers this computer's link to holds
 * and asks now (own-server-links.mjs `ready`). `cloudOf(id)`: what that server said last of its link to My Cloud, with
 * the Cloud's identity there (server-cloud-links.mjs `status`). `cloud()`: My Cloud as the person has it now. `awake()`:
 * the Admin said just now that My Cloud is awake (its word on sleep lags, and any request would wake it). `cloudId()`: My
 * Cloud's identity as this computer's own link to it holds it, null while there is none.
 */
/** What every switch said is shown again, unasked, for this long: a page asks each time it is drawn or focused. */
export const COMMANDS_FRESH_MS = 20_000;

export function createPlaceCommands({ fetch: fetchImpl, servers, cloudOf, cloud, awake, cloudId, log = () => {}, now = Date.now }) {
  const answer = async (origin, method, payload) => {
    try {
      const response = await fetchImpl(`${origin}${COMMANDS}`, { ...request, method, credentials: "include", signal: AbortSignal.timeout(20_000),
        headers: { accept: "application/json", origin, ...BACKGROUND_HEADERS, ...(payload === undefined ? {} : { "content-type": "application/json" }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      const body = await response.json().catch(() => null);
      return { status: response.status, places: record(body) && Array.isArray(body.places) ? body.places.filter(record) : null };
    } catch { return { status: 0, places: null }; }
  };
  /** Who answers at `origin`, asked with no sign-in of any kind. */
  async function identity(origin) {
    try {
      const response = await fetchImpl(`${origin}${IDENTITY}`, { ...request, credentials: "omit", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
      const body = await response.json().catch(() => null);
      return response.ok && record(body) && typeof body.environmentId === "string" ? body : null;
    } catch { return null; }
  }
  /** One request to a server's own grants, once it answered with no sign-in as the one linked and says it keeps them. */
  async function atServer(server, method, payload) {
    if (server.up?.() === false) return { status: 0, places: null };
    const there = await identity(server.origin);
    if (there?.environmentId !== server.environmentId) return { status: 0, places: null };
    if (!(Number(there.capabilities?.botLinkCommands) >= 1)) return { status: 404, places: null };
    if (server.up?.() === false) return { status: 0, places: null };
    return answer(server.origin, method, payload);
  }
  /** One request to My Cloud's own grants, only once the Admin said just now that it is awake. */
  async function atCloud(method, payload) {
    const mine = cloud();
    if (!mine.origin || mine.signedOut) return { status: 0, places: null };
    if (mine.asleep || !(await awake().catch(() => false)) || cloud().asleep) return { status: -1, places: null };
    return answer(mine.origin, method, payload);
  }
  const stateOf = (status) => (status === 200 ? "ready" : status === -1 ? "asleep" : status === 404 ? "outdated" : status === 401 || status === 403 ? "refused" : "unreached");
  /** The servers that link My Cloud now, each with the Cloud's identity there. Security: only where that is the My Cloud
   * this computer's own link proved; a server that says it links another place has no switch, and nothing is set there. */
  const pairs = () => {
    const mine = cloudId();
    return mine ? servers().flatMap((server) => {
      const there = cloudOf(server.environmentId);
      return KEY.test(server.key) && there?.on && there.cloud === mine ? [{ server, cloudId: mine }] : [];
    }) : [];
  };
  /** A place's grant as the place keeping it listed it: on, off, or null when it does not list that place. */
  const granted = (places, id, kind) => { const one = places?.find((place) => place.id === id && place.kind === kind); return one ? one.on === true : null; };

  let reading = null, last = null;
  async function read() {
    const linked = pairs();
    if (!linked.length) return [];
    const atMyCloud = await atCloud("GET");
    const rows = [];
    for (const { server, cloudId } of linked) {
      const there = await atServer(server, "GET");
      const toServer = granted(there.places, cloudId, "cloud"), toCloud = granted(atMyCloud.places, server.environmentId, "server");
      // A link one side does not list (it is being made, or just ended) has no switch yet.
      if (there.status !== 200 || toServer !== null) rows.push({ from: "cloud", to: server.key, on: toServer === true, state: stateOf(there.status) });
      if (atMyCloud.status !== 200 || toCloud !== null) rows.push({ from: server.key, to: "cloud", on: toCloud === true, state: stateOf(atMyCloud.status) });
    }
    return rows;
  }

  const api = {
    /** Each switch between My Cloud and a server that links it, as the place keeping it says now: `on`, and `state`
     * (`ready`, or why it can't be read or set now: `asleep`, `outdated`, `refused`, `unreached`). */
    read() {
      const linked = JSON.stringify(pairs());
      if (last && last.linked === linked && now() - last.at < COMMANDS_FRESH_MS) return Promise.resolve(last.rows);
      if (reading) return reading;
      const mine = read().then((rows) => { if (reading === mine) last = { at: now(), linked, rows }; return rows; }).finally(() => { if (reading === mine) reading = null; });
      reading = mine;
      return mine;
    },
    /** Turns one on or off at the place that keeps it; what every switch says after. Throws when that place did not keep it. */
    async set(from, to, on) {
      const serverKey = from === "cloud" ? to : to === "cloud" ? from : null;
      const pair = pairs().find((one) => one.server.key === serverKey);
      if (!pair) throw new Error("That place does not work with My Cloud now.");
      const done = from === "cloud"
        ? await atServer(pair.server, "PUT", { peer: placeKey(pair.cloudId), on: on === true })
        : await atCloud("PUT", { peer: placeKey(pair.server.environmentId), on: on === true });
      if (done.status !== 200) {
        log(`bot link: running commands between places was not changed (${stateOf(done.status)})`);
        throw new Error(stateOf(done.status));
      }
      // A read that started before this change would say what was there before it.
      reading = null;
      last = null;
      return api.read();
    },
  };
  return api;
}
