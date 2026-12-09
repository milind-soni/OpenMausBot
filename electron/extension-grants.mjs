// Security: only main allows MausBot, the Chrome extension, to sign in through this desktop app, and only after the person
// typed the code MausBot shows on the card; only main builds its grants. A grant is the first place a saved place's address
// leaves main, and it goes only to the holder of the sign-in's verifier, through this computer's own server. Renewal asks
// for no click, so main keeps its own record of what it granted each copy: it renews only places granted before and not
// removed since. The first code for a place after a typed Connect is fresh; every later one is marked `renewal`, through
// the Admin to a Cloud as well, so a place or account that removed the copy refuses it, and main then stops asking.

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
const REMOVED = "installation_removed";
/** What main asks a server for: the access a chat device has. The server's gate keeps MausBot there in any case, and an
 * older server without that gate then gives it no more. */
export const SERVER_SCOPES = Object.freeze(["client"]);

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
 * `issue`: `identity(place)` → environmentId, or `{ environmentId, binds }` (`binds`: the place advertises `extension.bind`);
 * `asleep(place)`; `pair(place, { installation, renewal, environmentId })` → `{ code, expiresAt }`,
 * or throws `{ reason, removed? }`.
 * `only(placeKey)`: a renewal pairs only the places it asks for; the rest are left out.
 */
export async function gatherGrants(places, { installation, renewal = false, issue, only = () => true, totalMs = GATHER_MS, issuerMs = ISSUER_MS }) {
  const deadline = Date.now() + totalMs;
  const one = async (place) => {
    if (place.kind === "workspace-here") return { failed: failure(place, null, "needs-app") };
    if ((place.kind === "cloud" || place.kind === "team") && !renewal && await issue.asleep(place)) return { failed: failure(place, null, "asleep") };
    let environmentId, binds;
    try {
      const said = await withTimeout(issue.identity(place), Math.min(issuerMs, Math.max(0, deadline - Date.now())));
      ({ environmentId, binds = true } = typeof said === "string" ? { environmentId: said } : said);
    } catch {
      return { failed: failure(place, null, "offline") };
    }
    // Security: a Cloud binds a code MausBot redeems to its copy only where it trusts the extension (`extension.bind`).
    // Anywhere else that code would open an ordinary session, outside MausBot's gate and its removal: none is asked for.
    if ((place.kind === "cloud" || place.kind === "team") && !binds) return { failed: failure(place, environmentId, "needs-update") };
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
  const copy = (installation) => {
    const entry = (state.copies[installation] ??= { granted: [], removed: [] });
    entry.fresh ??= [];
    return entry;
  };
  const save = () => { try { store.write(state); } catch { /* the record is a guard for renewals; a failed write leaves the last one */ } };
  return {
    /** The person typed the code and connected: `keys` are granted, and each one's next code is a fresh sign-in. */
    granted(installation, keys, paired = []) {
      const entry = copy(installation);
      entry.granted = [...new Set([...entry.granted, ...keys])];
      entry.removed = entry.removed.filter((key) => !keys.includes(key));
      entry.fresh = [...new Set([...entry.fresh, ...keys])].filter((key) => !paired.includes(key));
      save();
    },
    /** Whether `key`'s next code is the fresh one a typed Connect allows. */
    fresh(installation, key) {
      return Boolean(state.copies[installation]?.fresh?.includes(key));
    },
    /** A code for `key` was made: from now on it renews. */
    paired(installation, key) {
      const entry = copy(installation);
      if (!entry.fresh.includes(key)) return;
      entry.fresh = entry.fresh.filter((other) => other !== key);
      save();
    },
    removed(installation, key) {
      const entry = copy(installation);
      entry.removed = [...new Set([...entry.removed, key])];
      entry.fresh = entry.fresh.filter((other) => other !== key);
      save();
    },
    /** The copies granted any place of `accountId`: their removal on that account's sign-out everywhere. */
    copiesOf(accountId) {
      const prefix = `${accountId}:`;
      return Object.entries(state.copies).filter(([, entry]) => entry.granted.some((key) => key.startsWith(prefix))).map(([installation]) => installation);
    },
    /** Every place of `accountId` is removed from every copy. */
    accountRemoved(accountId) {
      const prefix = `${accountId}:`;
      for (const entry of Object.values(state.copies)) {
        entry.removed = [...new Set([...entry.removed, ...entry.granted.filter((key) => key.startsWith(prefix))])];
        entry.fresh = (entry.fresh ?? []).filter((key) => !key.startsWith(prefix));
      }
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

  /** The person typed `code` on the card for request `id` and clicked Connect: nothing is gathered until the server says
   * it is the code MausBot shows. */
  async function connect(id, code) {
    if (typeof id !== "string" || !/^[\w-]{24}$/.test(id)) return { ok: false, reason: "gone" };
    if (typeof code !== "string" || !code.trim() || code.length > 32) return { ok: false, reason: "wrong-code" };
    const listed = await local(LOGIN, { signal: AbortSignal.timeout(10_000) }).then(answer).catch(() => null);
    const request = listed?.ok ? listed.body?.requests?.find((candidate) => candidate.id === id && candidate.renew === false) : null;
    if (!request || !INSTALLATION.test(request.installation)) return { ok: false, reason: "gone" };
    const confirmed = await local(`${LOGIN}/${encodeURIComponent(id)}/confirm`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(10_000),
    }).then(answer).catch(() => null);
    if (!confirmed?.ok) {
      if (confirmed?.body?.code === "extension_login_wrong_code") return { ok: false, reason: "wrong-code", left: confirmed.body.left ?? 0 };
      return { ok: false, reason: confirmed?.status === 404 ? "gone" : "failed" };
    }
    const gathered = await gatherGrants(places(), { installation: request.installation, issue });
    const allowed = await allow(id, gathered).catch((error) => ({ ok: false, status: 0, body: { error: String(error?.message ?? error) } }));
    if (!allowed.ok) {
      log(`MausBot sign-in not allowed: ${allowed.status} ${allowed.body?.code ?? ""}`);
      return { ok: false, reason: allowed.status === 404 ? "gone" : "failed" };
    }
    record.granted(request.installation, gathered.grants.map((grant) => grant.placeKey), gathered.grants.filter((grant) => grant.exchange.kind === "pair").map((grant) => grant.placeKey));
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
      const key = placeKey(place.accountId, options.environmentId);
      try {
        const code = await issue.pair(place, { ...options, renewal: !record.fresh(installation, key) });
        record.paired(installation, key);
        return code;
      } catch (error) {
        if (error?.removed) record.removed(installation, key);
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

  /** The account signed this computer out remotely (sign out everywhere ends every app sign-in, this desktop's too): each
   * copy that reached its places is signed out of This computer as well, and none of its places renews again. */
  async function accountEnded(accountId) {
    if (typeof accountId !== "string" || !accountId) return;
    const copies = record.copiesOf(accountId);
    record.accountRemoved(accountId);
    for (const installation of copies) {
      const removed = await local(`${LOGIN}/remove`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installation }), signal: AbortSignal.timeout(10_000),
      }).then(answer).catch(() => null);
      if (!removed?.ok) log(`MausBot copy not signed out here: ${removed?.status ?? "unreachable"}`);
    }
  }

  return {
    connect,
    accountEnded,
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
      return { environmentId: id, binds: described.body?.capabilities?.extension?.bind === true };
    },
    async pair(place, { installation, renewal }) {
      if (place.kind === "server") {
        const answered = await json(await cookieFetch(`${place.origin}/api/auth/pairing`, {
          method: "POST", credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(ISSUER_MS),
          headers: { accept: "application/json", "content-type": "application/json", origin: place.origin },
          body: JSON.stringify({ label: MAUSBOT_LABEL, scopes: SERVER_SCOPES, ttlMs: CODE_TTL_MS, installation, ...(renewal ? { renewal: true } : {}) }),
        }));
        if (!answered.ok || typeof answered.body?.credential !== "string" || !Number.isSafeInteger(answered.body?.expiresAt)) {
          throw { reason: pairRefusal(answered.status), removed: answered.body?.code === REMOVED };
        }
        return { code: answered.body.credential, expiresAt: answered.body.expiresAt };
      }
      const client = account();
      if (!client) throw { reason: "not-allowed" };
      try {
        const grant = place.kind === "team" ? await client.pairTeam(place.teamId, installation, { renewal }) : await client.pairHome(place.cloudId ?? null, installation, { renewal });
        return { code: grant.code, expiresAt: grant.expiresAt };
      } catch (error) {
        // The Admin refused a removed copy (it removed it, or the Cloud did): recorded, so this place is never asked again.
        if (error?.code === REMOVED) throw { reason: "not-allowed", removed: true };
        throw { reason: error?.gone ? "not-allowed" : error?.status === 429 ? "rate-limited" : error?.status === 409 ? "asleep" : "error" };
      }
    },
  };
}
