// How each server saved by hand is doing, for Settings → Servers: connected, reconnecting after a passing problem, or
// blocked on something only the person can fix. Clouds and teams are the Admin's to report, never checked here.
import { allowedServerOrigin } from "./server-address.mjs";
import { failureKind } from "./server-probe.mjs";
import { placeReach } from "./place-reach.mjs";

export const RECONNECT = Object.freeze({ baseMs: 2_000, capMs: 300_000, healthyMs: 60_000, cantReachAfterMs: 120_000, timeoutMs: 15_000, refocusMs: 5_000 });
const INSTALLS = new Set(["npx", "global", "docker", "source", "podman-service"]);

/** Equal jitter: half of the doubled wait for sure, the other half at random, never past the cap. */
export function reconnectDelay(attempt, random = Math.random, { baseMs, capMs } = RECONNECT) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const release = (version) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  return parts ? parts.slice(1).map(Number) : null;
};

/** Whether `server` is an older release than `app`; an unknown version is never called behind. */
export function versionBehind(server, app) {
  const [ours, theirs] = [release(app), release(server)];
  if (!ours || !theirs) return false;
  for (let index = 0; index < 3; index++) if (theirs[index] !== ours[index]) return theirs[index] < ours[index];
  return false;
}

/** The addresses of the person's Clouds in the session (`state`, cloud-account.mjs): My Cloud, the others of their own and
 * their teams'. */
export function accountCloudOrigins(state) {
  const origins = new Set();
  if (state?.status !== "connected") return origins;
  for (const origin of [state.machine?.origin, ...(state.clouds ?? []).map((cloud) => cloud?.origin), ...(state.teams ?? []).map((team) => team?.machine?.origin)]) {
    if (typeof origin === "string" && origin) origins.add(origin);
  }
  return origins;
}

/** A proxy in front of a server answers for it while the server itself is stopped. */
const PROXY_DOWN = new Set([502, 503, 504]);

/**
 * One look at a saved server: `{ kind: "ok", version, install }`; `{ kind: "transient", cause }` for the network, a
 * timeout or a server restarting (`cause`: failureKind's word, `proxy` for a gateway answering while the server is
 * stopped, `notMausBot` for something else at the address); `{ kind: "blocked", reason }` for a session it no longer
 * takes (signedOut) or an address on the open internet over plain http (insecure), where nothing is sent at all.
 */
export async function checkServer(origin, fetchImpl, timeoutMs = RECONNECT.timeoutMs) {
  if (!allowedServerOrigin(origin)) return { kind: "blocked", reason: "insecure" };
  const get = (path, init = {}) => fetchImpl(`${origin}${path}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...init });
  try {
    const described = await get("/.well-known/openmausbot/environment", { credentials: "omit" });
    const body = described.ok ? await described.json().catch(() => null) : null;
    if (typeof body?.environmentId !== "string") return { kind: "transient", cause: PROXY_DOWN.has(described.status) ? "proxy" : "notMausBot" };
    const session = await get("/api/auth/session", { credentials: "include", headers: { origin } });
    await session.body?.cancel?.().catch(() => {});
    if (session.status === 401 || session.status === 403) return { kind: "blocked", reason: "signedOut" };
    if (!session.ok) return { kind: "transient", cause: PROXY_DOWN.has(session.status) ? "proxy" : "unreachable" };
    const install = body.capabilities?.install;
    return { kind: "ok", version: typeof body.version === "string" ? body.version.slice(0, 32) : null, install: INSTALLS.has(install) ? install : null };
  } catch (error) {
    return { kind: "transient", cause: failureKind(error) };
  }
}

/**
 * Keeps one timer per saved server. A reachable one is looked at again each minute; a passing problem retries with
 * `reconnectDelay` and reads "Can't reach" after two minutes; a blocked one waits for the person. `retry()` (a network
 * change, the app coming to the front) looks at once at every server with a passing problem; `retry(id)` (Try now,
 * after Pair again) looks at that one whatever its state. `recheck(id)`: something here just changed that server (an
 * install or an update finished, its tunnel opened), so it is looked at now, once checks have started at all.
 * `entries()`: the saved servers, `{ id, origin }`. `cloud(origin)`: that address is one of the person's Clouds (My Cloud,
 * another of theirs, a team's), even saved here by hand: never looked at here. The Admin reports on those, and this look's
 * signed-in session check would count as someone using the Cloud, keeping one on a plan that sleeps awake for good.
 */
export function createServerStatus({ entries: saved, check, appVersion, onChange = () => {}, random = Math.random, now = Date.now, setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, cloud = () => false }) {
  const entries = () => saved().filter((entry) => !entry.origin || !cloud(entry.origin));
  const rows = new Map();
  let stopped = false;
  let started = false;
  let lastRefocus = -Infinity;

  const schedule = (row, ms) => {
    cancel(row.timer);
    row.timer = stopped ? null : later(() => void look(row), ms);
    row.timer?.unref?.();
  };

  async function look(row) {
    cancel(row.timer);
    row.timer = null;
    const generation = ++row.generation;
    const result = await check(row.origin).catch(() => ({ kind: "transient", cause: "unreachable" }));
    if (stopped || rows.get(row.id) !== row || generation !== row.generation) return;
    if (result.kind === "ok") {
      if (row.state !== "connected") row.since = now();
      Object.assign(row, { state: "connected", attempt: 0, failingSince: null, cause: null, version: result.version, install: result.install });
      schedule(row, RECONNECT.healthyMs);
    } else if (result.kind === "blocked") {
      if (row.state !== result.reason) row.since = now();
      Object.assign(row, { state: result.reason, attempt: 0, failingSince: null, cause: null });
    } else {
      row.failingSince ??= now();
      const state = now() - row.failingSince >= RECONNECT.cantReachAfterMs ? "cantReach" : "reconnecting";
      if (state === "reconnecting" || row.state !== "cantReach") row.since = row.failingSince;
      row.state = state;
      row.cause = result.cause ?? "unreachable";
      schedule(row, reconnectDelay(row.attempt++, random));
    }
    onChange();
  }

  const failing = (row) => row.state === "reconnecting" || row.state === "cantReach";

  const status = {
    sync() {
      if (stopped) return;
      started = true;
      const wanted = new Map(entries().filter((entry) => entry.origin).map((entry) => [entry.id, entry.origin]));
      for (const [id, row] of rows) {
        if (wanted.get(id) === row.origin) continue;
        cancel(row.timer);
        rows.delete(id);
      }
      for (const [id, origin] of wanted) {
        if (rows.has(id)) continue;
        const row = { id, origin, state: "checking", since: now(), attempt: 0, failingSince: null, cause: null, version: null, install: null, timer: null, generation: 0 };
        rows.set(id, row);
        void look(row);
      }
    },
    retry(id) {
      if (id !== undefined) {
        const row = rows.get(id);
        if (row) void look(row);
        return;
      }
      if (now() - lastRefocus < RECONNECT.refocusMs) return;
      lastRefocus = now();
      for (const row of rows.values()) if (failing(row)) void look(row);
    },
    recheck(id) {
      if (!started || stopped) return;
      const known = rows.has(id);
      status.sync();
      if (known) status.retry(id);
    },
    /** The saved servers it checks, `{ id, origin }`, whether or not they were looked at yet. */
    saved() {
      return entries().filter((entry) => entry.origin).map(({ id, origin }) => ({ id, origin }));
    },
    list() {
      return [...rows.values()].map((row) => {
        const behind = versionBehind(row.version, appVersion);
        const reach = placeReach({ origin: row.origin, status: { state: row.state, cause: row.cause, behind } });
        return { id: row.id, state: row.state, since: row.since, version: row.version, behind, install: row.install,
          ...(row.cause && failing(row) ? { cause: row.cause } : {}), ...(reach ? { reach } : {}) };
      });
    },
    stop() {
      stopped = true;
      for (const row of rows.values()) cancel(row.timer);
      rows.clear();
    },
  };
  return status;
}

/**
 * Settings → Servers' channels (`guard`: this computer's own page only), and the moments worth an immediate retry: the
 * app coming to the front, the computer waking, and the network coming back (`online()`, looked at every 10 s).
 * Checks start the first time the page asks, so a person who never opens Servers sends nothing. `alsoRetry`: anything
 * else that waits for the network, told at the same moments.
 */
export function installServerStatus({ ipcMain, guard, status, app, powerMonitor, online = () => true, alsoRetry = () => {}, setInterval: every = setInterval }) {
  const retry = () => { status.retry(); alsoRetry(); };
  ipcMain.handle("environments:status", guard("environments:status", () => { status.sync(); return status.list(); }));
  ipcMain.handle("environments:retry", guard("environments:retry", (_event, id) => { status.sync(); status.retry(typeof id === "string" ? id : undefined); }));
  app.on("browser-window-focus", retry);
  powerMonitor.on("resume", retry);
  let wasOnline = online();
  every(() => {
    const now = online();
    if (now && !wasOnline) retry();
    wasOnline = now;
  }, 10_000).unref?.();
}
