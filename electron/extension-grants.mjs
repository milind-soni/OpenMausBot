// Security: only main allows MausBot, the Chrome extension, to sign in through this desktop app, and only main builds its
// grants. A grant is the first place a saved place's address leaves main, and it goes only to the holder of the sign-in's
// verifier, through this computer's own server. Renewal asks for no click, so main keeps its own record of
// what it granted each copy: it renews only places granted before and not removed since, and marks those codes `renewal`
// so a place that removed the copy refuses them.

/** The extension IDs this computer's server lets start a sign-in: the development build's in a development app. The store
 * assigns production's; until it does, a packaged app lets none in unless OMB_EXTENSION_IDS names one. */
export const MAUSBOT_DEVELOPMENT_ID = "gphcbacmfpoamenenhjhmpfdhikhghak";
export const MAUSBOT_PRODUCTION_ID = null;
export const MAUSBOT_LABEL = "MausBot (Chrome)";
export const GATHER_MS = 20_000;
export const ISSUER_MS = 10_000;
/** What main asks an OpenMausBot place for: a code lives three minutes (a place's minimum is one). */
export const CODE_TTL_MS = 180_000;
const LOGIN = "/api/auth/extension-login";
const INSTALLATION = /^mbx_[A-Za-z0-9_-]{22}$/;
const LOCAL_ID = "local";

export function extensionIds(env, packaged) {
  if (typeof env.OMB_EXTENSION_IDS === "string") return env.OMB_EXTENSION_IDS;
  return (packaged ? [MAUSBOT_PRODUCTION_ID] : [MAUSBOT_PRODUCTION_ID, MAUSBOT_DEVELOPMENT_ID]).filter(Boolean).join(",");
}

export const placeKey = (accountId, environmentId) => `${accountId ?? "none"}:${environmentId}`;

/**
 * Each saved place as main reaches it, in the rail's terms: This computer is the sign-in itself; another workspace of this
 * computer's needs the app; a Cloud or a team's Cloud is asked for when opened; a server is paired now.
 * @param {{ environments: any[], mine: string | null, accountId: string | null, clouds: any[] }} input
 */
export function grantPlaces({ environments, mine, accountId, clouds }) {
  return environments.flatMap((entry) => {
    if (!entry || entry.id === LOCAL_ID) return [];
    const base = { entryId: entry.id, name: String(entry.name ?? "").slice(0, 200) || "Place", ...(entry.color ? { color: entry.color } : {}) };
    if (entry.kind === "local") return [{ ...base, kind: "workspace-here" }];
    if (typeof entry.origin !== "string") return [];
    if (entry.team) return [{ ...base, kind: "team", origin: entry.origin, accountId, role: entry.team.role, teamId: entry.team.id }];
    if (entry.origin === mine || entry.home || entry.cloud) {
      const listed = clouds.find((cloud) => cloud?.origin === entry.origin) ?? null;
      return [{ ...base, kind: "cloud", origin: entry.origin, accountId, role: entry.cloud?.role ?? listed?.role ?? "owner", cloudId: entry.cloud?.id ?? (entry.origin === mine ? null : listed?.id ?? null) }];
    }
    return [{ ...base, kind: "server", origin: entry.origin, accountId: null, role: "admin", reach: entry.ssh ? "desktop" : "direct" }];
  });
}

const failure = (place, environmentId, reason) => ({ placeKey: placeKey(place.accountId, environmentId ?? `${place.kind}_${place.entryId}`.replace(/[^\w-]/g, "_")), name: place.name, reason });

const withTimeout = (work, ms) => {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { timeout: true })), ms); })])
    .finally(() => clearTimeout(timer));
};

/**
 * Grants for these places, at most `totalMs` in all and `issuerMs` for each; a slow or failing place goes in `failed`.
 * `issue`: `identity(place)` → environmentId; `asleep(place)`; `pair(place, { installation, renewal, environmentId })` → `{ code, expiresAt }`,
 * or throws `{ reason, removed? }`.
 * `only(placeKey)`: a renewal pairs only the places it asks for; the rest are left out.
 */
export async function gatherGrants(places, { installation, renewal = false, issue, only = () => true, totalMs = GATHER_MS, issuerMs = ISSUER_MS }) {
  const deadline = Date.now() + totalMs;
  const one = async (place) => {
    if (place.kind === "workspace-here") return { failed: failure(place, null, "needs-app") };
    if ((place.kind === "cloud" || place.kind === "team") && !renewal && await issue.asleep(place)) return { failed: failure(place, null, "asleep") };
    let environmentId;
    try {
      environmentId = await withTimeout(issue.identity(place), Math.min(issuerMs, Math.max(0, deadline - Date.now())));
    } catch {
      return { failed: failure(place, null, "offline") };
    }
    if (!only(placeKey(place.accountId, environmentId))) return {};
    const grant = {
      placeKey: placeKey(place.accountId, environmentId), kind: place.kind, name: place.name, ...(place.color ? { color: place.color } : {}),
      origin: place.origin, environmentId, ...(place.accountId ? { accountId: place.accountId } : {}), role: place.role, reach: place.reach ?? "direct",
    };
    if (place.kind !== "server" && !renewal) return { grant: { ...grant, exchange: { kind: "on-open" } } };
    try {
      const code = await withTimeout(issue.pair(place, { installation, renewal, environmentId }), Math.min(issuerMs, Math.max(0, deadline - Date.now())));
      return { grant: { ...grant, exchange: { kind: "pair", code: code.code, expiresAt: code.expiresAt } } };
    } catch (error) {
      return { failed: failure(place, environmentId, error?.reason ?? (error?.timeout ? "offline" : "error")) };
    }
  };
  const settled = await Promise.all(places.map(one));
  return { grants: settled.flatMap((result) => (result.grant ? [result.grant] : [])), failed: settled.flatMap((result) => (result.failed ? [result.failed] : [])) };
}

/** Why a place refused a code, as the extension shows it. */
export function pairRefusal(status) {
  if (status === 401 || status === 403) return "not-allowed";
  if (status === 429) return "rate-limited";
  if (status === 404 || status === 405) return "needs-update";
  if (status === 503 || status === 502 || status === 504) return "asleep";
  return "error";
}

/**
 * What main granted each copy of MausBot, by place key, and what was removed from it since. Only this record lets a renewal
 * through: a place never granted, or removed, is `not-allowed`.
 * @param {{ read(): any, write(value: any): void }} store
 */
export function createGrantRecord(store) {
  const load = () => {
    try {
      const value = store.read();
      return value && typeof value === "object" && value.copies && typeof value.copies === "object" ? value : { copies: {} };
    } catch {
      return { copies: {} };
    }
  };
  let state = load();
  const copy = (installation) => (state.copies[installation] ??= { granted: [], removed: [] });
  const save = () => { try { store.write(state); } catch { /* the record is a guard for renewals; a failed write leaves the last one */ } };
  return {
    granted(installation, keys) {
      const entry = copy(installation);
      entry.granted = [...new Set([...entry.granted, ...keys])];
      entry.removed = entry.removed.filter((key) => !keys.includes(key));
      save();
    },
    removed(installation, key) {
      const entry = copy(installation);
      entry.removed = [...new Set([...entry.removed, key])];
      save();
    },
    renewable(installation, key) {
      const entry = state.copies[installation];
      return Boolean(entry && entry.granted.includes(key) && !entry.removed.includes(key));
    },
    reload() { state = load(); },
  };
}

/** This computer's lending registration with My Cloud (`env`), which its Chrome link names so My Cloud picks the Chrome on
 * the computer whose person sent a turn; null while nothing is lent there. */
export function lendingIdFor(env, sharing) {
  const lent = env && sharing ? sharing.lentToCloud(env) : null;
  return lent && typeof lent.lendingId === "string" ? lent.lendingId : null;
}

/**
 * Connect and renew. `local(route, init)`: this computer's server with main's owner capability. `places()`: grantPlaces for
 * now. `issue`: as gatherGrants. `computerId()`: this computer's lending registration, if any.
 */
export function createExtensionLoginMain({ local, places, issue, record, computerId = () => null, log = () => {} }) {
  const answer = async (response) => ({ ok: response.ok, status: response.status, body: await response.json().catch(() => null) });
  const allow = async (id, body) => answer(await local(`${LOGIN}/${encodeURIComponent(id)}/allow`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, computerId: computerId() ?? null }), signal: AbortSignal.timeout(15_000),
  }));

  /** The person clicked Connect on the card for request `id`. */
  async function connect(id) {
    if (typeof id !== "string" || !/^[\w-]{24}$/.test(id)) return { ok: false, reason: "gone" };
    const listed = await local(LOGIN, { signal: AbortSignal.timeout(10_000) }).then(answer).catch(() => null);
    const request = listed?.ok ? listed.body?.requests?.find((candidate) => candidate.id === id && candidate.renew === false) : null;
    if (!request || !INSTALLATION.test(request.installation)) return { ok: false, reason: "gone" };
    const gathered = await gatherGrants(places(), { installation: request.installation, issue });
    const allowed = await allow(id, gathered).catch((error) => ({ ok: false, status: 0, body: { error: String(error?.message ?? error) } }));
    if (!allowed.ok) {
      log(`MausBot sign-in not allowed: ${allowed.status} ${allowed.body?.code ?? ""}`);
      return { ok: false, reason: allowed.status === 404 ? "gone" : "failed" };
    }
    record.granted(request.installation, gathered.grants.map((grant) => grant.placeKey));
    return { ok: true };
  }

  /** This computer's server asks main to renew a copy's places, with no card. */
  async function renew(message) {
    const { id, installation, places: keys } = message;
    if (typeof id !== "string" || !INSTALLATION.test(installation) || !Array.isArray(keys)) return;
    const wanted = new Set(keys.filter((key) => typeof key === "string" && record.renewable(installation, key)));
    const refused = keys.filter((key) => typeof key === "string" && !wanted.has(key)).map((key) => ({ placeKey: key, name: key, reason: "not-allowed" }));
    const known = places().filter((place) => place.kind !== "workspace-here");
    const pair = async (place, options) => {
      try {
        return await issue.pair(place, options);
      } catch (error) {
        if (error?.removed) record.removed(installation, placeKey(place.accountId, options.environmentId));
        throw error;
      }
    };
    const gathered = wanted.size ? await gatherGrants(known, { installation, renewal: true, issue: { ...issue, pair }, only: (key) => wanted.has(key) }) : { grants: [], failed: [] };
    const answered = new Set([...gathered.grants, ...gathered.failed].map((entry) => entry.placeKey));
    const failed = [...refused, ...gathered.failed.filter((entry) => wanted.has(entry.placeKey)),
      ...[...wanted].filter((key) => !answered.has(key)).map((key) => ({ placeKey: key, name: key, reason: "offline" }))];
    const grants = gathered.grants;
    const allowed = await allow(id, { grants, failed }).catch(() => null);
    if (!allowed?.ok) log(`MausBot renewal not allowed: ${allowed?.status ?? "unreachable"}`);
  }

  return {
    connect,
    /** A message from this computer's server; true when it was a renewal. */
    receive(message) {
      if (message?.type !== "openmausbot:extension-renew") return false;
      void renew(message).catch((error) => log(`MausBot renewal failed: ${error?.message ?? error}`));
      return true;
    },
  };
}

/**
 * How main gets each kind of code. `cookieFetch`: the window's own sign-in at a server (its cookie, same-origin);
 * `account()`: the MausBot account client (pairHome, pairTeam); `asleep(place)`: a Cloud main knows is asleep.
 */
export function createGrantIssuers({ fetch: plainFetch, cookieFetch, account, asleep = () => false }) {
  const json = async (response) => ({ ok: response.ok, status: response.status, body: await response.json().catch(() => null) });
  return {
    asleep,
    async identity(place) {
      const described = await json(await plainFetch(`${place.origin}/.well-known/openmausbot/environment`, { cache: "no-store", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(ISSUER_MS) }));
      const id = described.ok ? described.body?.environmentId : null;
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw new Error("not an OpenMausBot place");
      return id;
    },
    async pair(place, { installation, renewal }) {
      if (place.kind === "server") {
        const answered = await json(await cookieFetch(`${place.origin}/api/auth/pairing`, {
          method: "POST", credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(ISSUER_MS),
          headers: { accept: "application/json", "content-type": "application/json", origin: place.origin },
          body: JSON.stringify({ label: MAUSBOT_LABEL, scopes: ["admin", "client"], ttlMs: CODE_TTL_MS, installation, ...(renewal ? { renewal: true } : {}) }),
        }));
        if (!answered.ok || typeof answered.body?.credential !== "string" || !Number.isSafeInteger(answered.body?.expiresAt)) {
          throw { reason: pairRefusal(answered.status), removed: answered.body?.code === "installation_removed" };
        }
        return { code: answered.body.credential, expiresAt: answered.body.expiresAt };
      }
      const client = account();
      if (!client) throw { reason: "not-allowed" };
      try {
        const grant = place.kind === "team" ? await client.pairTeam(place.teamId, installation) : await client.pairHome(place.cloudId ?? null, installation);
        return { code: grant.code, expiresAt: grant.expiresAt };
      } catch (error) {
        throw { reason: error?.gone ? "not-allowed" : error?.status === 429 ? "rate-limited" : error?.status === 409 ? "asleep" : "error" };
      }
    },
  };
}
