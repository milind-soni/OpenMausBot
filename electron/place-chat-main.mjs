// Main's side of a My Cloud bot opened in place on this computer's page (src/lib/place-chat.ts): the one owner session at
// My Cloud that this computer's server forwards that bot's conversation with (server/places/place-proxy.ts).
//
// The session is opened on the person's first click on a My Cloud row, never at start, and kept for the app's run: the
// Admin's one-time code for the person's own My Cloud, redeemed there alone, as every send to My Cloud is
// (cloud-send-main.mjs). Its token goes to this computer's server over the server's private port and is kept in memory
// only, here and there: never on disk, never to a page. It is signed out at My Cloud when the joined list goes off, the
// account or My Cloud changes, and the app quits.
//
// A sleeping My Cloud is woken through the Admin first, as opening its page does; the row shows "waking" meanwhile.
//
// A bot on a server of the person's own opens the same way, with a session of its own per server. Main mints it with
// this window's sign-in there (a pairing code, redeemed at once), so it is the owner's as the window's is.
// Security: the server is only ever the one own-places.mjs lists for that key (it proved it is this person's alone, and
// its identity is pinned), asked again who it is right before the code is made and again by the answer that carries the
// token. A server set up over ssh is used only while its tunnel is up: with it down, anything may listen on that port,
// so the session is taken from this computer's server at once and no sign-out is sent there. A session let go while
// main still lists its server at that address (the place turned off, the app quitting) is signed out there at once, as
// this computer's server was using it a moment before. Otherwise a sign-out goes only once the server at that address
// answers with the identity the session was made at; one that can't be sent is kept, in memory, and sent when that
// server is back.
//
// Before anything carries this window's sign-in to a server, the server at that address is asked who it is without any
// sign-in, and must answer with the pinned identity: another server answering there is sent no cookie. The sessions
// this computer made at a server are remembered by their ids (never their tokens) in a file, so one left by a crash or
// a missed quit is removed the next time that server is seen. A session also goes when this window's sign-in at that
// server ends, wherever the person signed out.
import nodeFs from "node:fs";
import { BACKGROUND_HEADERS } from "./cloud-power.mjs";
import { serverRequests } from "./own-home-main.mjs";

/** How a session this opens is named in My Cloud's list of signed-in devices. */
export const PLACE_CHAT_LABEL = "This computer's window";
/** A click waits this long for My Cloud to wake and sign this in, and no longer: then it opens My Cloud's page instead. */
export const OPEN_WAIT_MS = 60_000;
const PAIR_MS = 30_000;
const SESSION_TOKEN = /^omb_sess_[\w-]{8,256}$/;
const CLOUD = "cloud";
const SERVER_KEY = /^s[0-9a-f]{8}$/;
const BOT_ID = /^[\w-]{1,128}$/;
const CHECK_MS = 10_000;
/** The most sign-outs kept for servers that could not be told yet. */
const OWED_MAX = 20;
/** The ids of sessions this computer made, kept by place so a leftover can be removed: `{ v: 1, made: { [key]: ids } }`. */
export const PLACE_SESSIONS_FILE = "place-sessions.json";
const SESSION_ID = /^[\w-]{1,64}$/;
const MADE_MAX = 10;
/** A change to this window's cookies is looked into this long after the last one. */
const SIGN_IN_SETTLE_MS = 500;

/** The ids file in the desktop app's own folder: read, and written whole, readable by this person only. */
export function placeSessionsFile(file, fs = nodeFs) {
  return {
    read: () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } },
    write: (value) => { const temporary = `${file}.${process.pid}.tmp`; fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, file); },
  };
}

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {{
 *   cloud(): { origin: string | null, account: string | null, asleep: boolean },
 *   grant(): Promise<{ origin: string, code: string }>,
 *   wake(): Promise<unknown>,
 *   server(): { postMessage(message: unknown): void } | null | undefined,
 *   fetch: typeof fetch,
 *   servers?: { place(key: string): { id: string, origin: string, name: string, environmentId: string, state: string } | null, tunnel(id: string): string | null } | null,
 *   log?(line: string): void,
 *   now?(): number,
 *   delay?(ms: number): Promise<void>,
 * }} deps `grant()`: the Admin's one-time code for the person's My Cloud (`pairHome`). `wake()`: starts a sleeping My Cloud
 * through the Admin (`wakeHome`). `server()`: this computer's server process, null while it is not running. `fetch`: this
 * window's own requests, with its sign-ins. `servers.place(key)`: the server of the person's own main lists under that
 * key now (own-places.mjs `place`), null for any other. `servers.tunnel(id)`: the state of that saved entry's ssh tunnel,
 * null for a server not reached through one. `made`: where the ids of the sessions made at servers are kept
 * (placeSessionsFile). `signIns(changed)`: calls `changed(domain)` whenever a cookie of this window's is removed.
 */
export function createPlaceChatMain({ cloud, grant, wake, server, fetch: fetchImpl, servers = null, made = null, signIns = null, log = () => {}, now = Date.now, delay = (ms) => new Promise((done) => setTimeout(done, ms)),
  later = setTimeout, cancelLater = clearTimeout }) {
  /** The open session: the Cloud and account it belongs to, and its token. */
  let session = null;
  let opening = null;
  let epoch = 0;

  const scope = () => { const { origin, account } = cloud(); return origin ? `${origin}\n${account ?? ""}` : null; };
  const tell = (value, place = CLOUD) => {
    try { server()?.postMessage({ type: "openmausbot:place-session", place, ...value }); } catch (error) { log(`place chat: server not told (${error?.message ?? error})`); }
  };

  async function pair(origin) {
    const given = await grant();
    if (!record(given) || given.origin !== origin || typeof given.code !== "string") throw new Error("no grant for this Cloud");
    const response = await fetchImpl(`${origin}/api/auth/pair`, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(PAIR_MS),
      headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ code: given.code, label: PLACE_CHAT_LABEL }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.token !== "string" || !SESSION_TOKEN.test(body.token)) throw Object.assign(new Error(`pair refused (${response.status})`), { status: response.status });
    return body.token;
  }

  async function open(mine) {
    const { origin, asleep } = cloud();
    const key = scope();
    if (!origin || !key) return { ok: false };
    if (asleep) await Promise.resolve().then(wake).catch(() => null);
    const deadline = now() + OPEN_WAIT_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const token = await pair(origin);
        if (mine !== epoch || scope() !== key) { void signOut({ origin, token }); return { ok: false }; }
        session = { key, origin, token };
        tell({ origin, token });
        return { ok: true };
      } catch (error) {
        // A Cloud that is starting answers nothing for a while; one that refuses the code says so at once.
        const refused = typeof error?.status === "number" && error.status >= 400 && error.status < 500;
        if (refused || now() >= deadline || mine !== epoch) { log(`place chat: no session (${error?.message ?? error})`); return { ok: false }; }
        await delay(Math.min(2_000 * (attempt + 1), 5_000));
      }
    }
  }

  async function signOut(old) {
    try {
      const response = await fetchImpl(`${old.origin}/api/auth/logout`, { method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${old.token}`, ...BACKGROUND_HEADERS }, body: "{}" });
      await response.body?.cancel?.();
      return response.ok === true;
    } catch { return false; }
  }

  /** Each server's open session, by its place's key: the saved entry and identity it was made at, and its token. */
  const held = new Map();
  const minting = new Map();
  const epochs = new Map();
  /** Sign-outs a server could not be sent yet. */
  let owed = [];
  const epochOf = (key) => epochs.get(key) ?? 0;

  /** The listed server for `key` that may be talked to now: never one whose ssh tunnel is not up. */
  function reachable(key) {
    const place = SERVER_KEY.test(key) ? servers?.place(key) ?? null : null;
    if (!place) return null;
    const tunnel = servers.tunnel(place.id);
    return tunnel === null || tunnel === "up" ? place : null;
  }
  const sameServer = (place, session) => Boolean(place) && place.id === session.id && place.origin === session.origin && place.environmentId === session.environmentId;

  /** Whether the server at `session.origin` is, right now, the one the session was made at. Asked without any sign-in. */
  async function stillThere(session) {
    const tunnel = servers?.tunnel(session.id) ?? null;
    if (tunnel !== null && tunnel !== "up") return false;
    try {
      const response = await fetchImpl(`${session.origin}/.well-known/openmausbot/environment`, { redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(CHECK_MS), headers: { accept: "application/json" } });
      const body = await response.json().catch(() => null);
      return response.ok && body?.environmentId === session.environmentId;
    } catch { return false; }
  }

  /** Signs a server's session out there, or keeps it to send later: the token goes only to the server it is of.
   * `listed`: main lists that server at that address right now, as this computer's server was using it a moment ago, so
   * it is signed out at once (an app that is quitting has no time to ask first). */
  async function revoke(session, listed = false) {
    if (listed || await stillThere(session)) return void (await signOut(session) && forgetMade(session));
    owed = [...owed.filter((other) => other.token !== session.token), session].slice(-OWED_MAX);
  }
  async function settleOwed() {
    for (const session of owed) {
      if (!(await stillThere(session))) continue;
      owed = owed.filter((other) => other !== session);
      if (await signOut(session)) forgetMade(session);
    }
  }

  /** The ids of the sessions this computer made at each place, as the file has them. */
  function madeIds() {
    let value = null;
    try { value = made?.read() ?? null; } catch {}
    const kept = record(value) && value.v === 1 && record(value.made) ? value.made : {};
    return Object.fromEntries(Object.entries(kept).filter(([key, ids]) => SERVER_KEY.test(key) && Array.isArray(ids)).map(([key, ids]) => [key, ids.filter((id) => typeof id === "string" && SESSION_ID.test(id)).slice(-MADE_MAX)]));
  }
  function keepMade(key, ids) {
    if (!made) return;
    const all = madeIds();
    if (ids.length) all[key] = ids.slice(-MADE_MAX); else delete all[key];
    try { made.write({ v: 1, made: all }); } catch (error) { log(`place chat: could not keep which sessions were made (${error?.message ?? error})`); }
  }

  /** A session signed out at its server is no leftover to remove later. */
  function forgetMade(session) {
    if (!session.key || !session.sid) return;
    const ids = madeIds()[session.key] ?? [];
    if (ids.includes(session.sid)) keepMade(session.key, ids.filter((id) => id !== session.sid));
  }

  /** Whether this window's sign-in at `place` is its one owner's right now. The server says who it is first, without
   * any sign-in: only the pinned one is then sent the cookie. */
  async function ownerThere(place) {
    if (!(await stillThere(place))) return null;
    const at = serverRequests(place, fetchImpl);
    const who = await at.who();
    return who.signedIn && who.own && who.environmentId === place.environmentId ? at : false;
  }

  /** Removes the sessions this computer made at `place` before (a crash or a missed quit left them), all but `keep`. */
  async function sweep(key, at, keep = null) {
    const left = [];
    for (const id of madeIds()[key] ?? []) {
      if (id === keep) { left.push(id); continue; }
      try { const gone = await at.call("DELETE", `/api/auth/sessions/${id}`, undefined, { timeoutMs: CHECK_MS }); if (!gone.ok && gone.status !== 404) left.push(id); } catch { left.push(id); }
    }
    keepMade(key, left);
  }

  async function mint(place, key) {
    const at = await ownerThere(place);
    if (!at) throw new Error(at === null ? "another server answers at that address, or none" : "not this person's own server now");
    await sweep(key, at);
    // The owner's own scopes and an ordinary device: a narrower or timed session (`tokenTtlMs`) is a script token to
    // the server, which is not the owner's device there, so its turns would not carry the owner's name or reach a
    // computer lent to that server. What bounds a leftover instead is the sweep above.
    const opened = await at.call("POST", "/api/auth/pairing", { label: PLACE_CHAT_LABEL }, { timeoutMs: PAIR_MS });
    const code = opened.ok && typeof opened.body?.code === "string" ? opened.body.code : null;
    if (!code) throw new Error(`no pairing code (${opened.status})`);
    const response = await fetchImpl(`${place.origin}/api/auth/pair`, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(PAIR_MS),
      headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ code, label: PLACE_CHAT_LABEL }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.token !== "string" || !SESSION_TOKEN.test(body.token)) throw new Error(`pair refused (${response.status})`);
    const sid = typeof body.session?.id === "string" && SESSION_ID.test(body.session.id) ? body.session.id : null;
    const session = { id: place.id, origin: place.origin, environmentId: place.environmentId, name: place.name, token: body.token, key, sid };
    if (sid) keepMade(key, [...(madeIds()[key] ?? []), sid]);
    // The server that made the token says which one it is: any other, and the token is not kept.
    if (body.environment?.environmentId !== place.environmentId) { void revoke(session); throw new Error("another server answered"); }
    return session;
  }

  async function openServer(key, place, mine) {
    let session;
    try { session = await mint(place, key); } catch (error) { log(`place chat: no session at a server (${error?.message ?? error})`); return { ok: false }; }
    if (mine !== epochOf(key) || !sameServer(reachable(key), session)) { void revoke(session); return { ok: false }; }
    held.set(key, session);
    tell({ origin: session.origin, token: session.token, name: session.name }, key);
    watchSignIns();
    return { ok: true };
  }

  /** A held session goes once this window's sign-in at its server is no longer its owner's. */
  async function recheck(key) {
    const had = held.get(key), place = reachable(key);
    if (!had || !sameServer(place, had)) return;
    let at;
    try { at = await ownerThere(place); } catch { return; }
    if (at === false && held.get(key) === had) await closeServer(key);
  }
  let watching = false, settling = null;
  const wanted = new Set();
  function watchSignIns() {
    if (watching || !signIns) return;
    watching = true;
    try {
      signIns((domain) => {
        const host = String(domain ?? "").replace(/^\./, "");
        for (const [key, session] of held) { try { if (new URL(session.origin).hostname === host) wanted.add(key); } catch {} }
        if (!wanted.size || settling) return;
        settling = later(() => { settling = null; const keys = [...wanted]; wanted.clear(); for (const key of keys) void recheck(key).catch(() => {}); }, SIGN_IN_SETTLE_MS);
        settling?.unref?.();
      });
    } catch (error) { log(`place chat: sign-ins not watched (${error?.message ?? error})`); }
  }
  /** The places already looked at for sessions an earlier run left behind. */
  const swept = new Set();
  async function sweepLeftovers() {
    for (const key of Object.keys(madeIds())) {
      if (swept.has(key) || held.has(key) || minting.has(key)) continue;
      const place = reachable(key);
      if (!place || place.state !== "ready") continue;
      swept.add(key);
      try { const at = await ownerThere(place); if (at) await sweep(key, at); else swept.delete(key); } catch { swept.delete(key); }
    }
  }

  function closeServer(key) {
    epochs.set(key, epochOf(key) + 1);
    minting.delete(key);
    const old = held.get(key);
    if (!old) return Promise.resolve();
    held.delete(key);
    tell({ token: null }, key);
    return revoke(old, sameServer(reachable(key), old));
  }

  function ensureServer(key, fresh) {
    const place = reachable(key), had = held.get(key);
    // `fresh`: the server refused the one held (it was signed out there): a new one replaces it.
    if (had && (fresh || !sameServer(place, had))) void closeServer(key);
    if (!place) return Promise.resolve({ ok: false });
    const session = held.get(key);
    if (session) { tell({ origin: session.origin, token: session.token, name: session.name }, key); return Promise.resolve({ ok: true }); }
    if (!minting.has(key)) {
      const mine = epochOf(key);
      const work = openServer(key, place, mine).finally(() => { if (minting.get(key) === work) minting.delete(key); });
      minting.set(key, work);
    }
    return minting.get(key);
  }

  return {
    /** Gets the session ready for a click on a row: the one already open (told to the server again, which may have
     * restarted since), or a new one. `place`: My Cloud, or the key of a server of the person's own. `{ ok: false }`
     * when there is no such place or it can't sign this in. */
    ensure({ fresh = false, place = CLOUD } = {}) {
      if (place !== CLOUD) return ensureServer(String(place), fresh);
      const key = scope();
      // `fresh`: My Cloud refused the one held (it was signed out there): a new one replaces it.
      if (session && (session.key !== key || fresh)) this.close();
      if (session) { tell({ origin: session.origin, token: session.token }); return Promise.resolve({ ok: true }); }
      if (!opening) {
        const mine = epoch;
        opening = open(mine).finally(() => { if (epoch === mine) opening = null; });
      }
      return opening;
    },
    /** The bot the person opened here, by its own id at `place`, once its session is ready: this computer's server
     * forwards only what is about the bots it is told of this way. */
    openBot(bot, place = CLOUD) {
      if (typeof bot !== "string" || !BOT_ID.test(bot)) return false;
      try { server()?.postMessage({ type: "openmausbot:place-bot", place, bot }); return true; } catch (error) { log(`place chat: server not told (${error?.message ?? error})`); return false; }
    },
    /** The session is let go: at its place, and in this computer's server. With no `place`, every one. */
    close(place) {
      if (place === undefined && settling) { cancelLater(settling); settling = null; wanted.clear(); }
      if (place === undefined) return Promise.all([this.close(CLOUD), ...[...new Set([...held.keys(), ...minting.keys()])].map(closeServer)]).then(() => {});
      if (place !== CLOUD) return closeServer(String(place));
      epoch += 1;
      opening = null;
      const old = session;
      session = null;
      if (!old) return Promise.resolve();
      tell({ token: null });
      return signOut(old);
    },
    /** A server's session goes the moment its place is no longer listed as the person's own, is another server, is one
     * this window is signed out of, or is behind a tunnel that is not up. Then any sign-out still owed is sent. */
    reconcile() {
      const gone = [...new Set([...held.keys(), ...minting.keys()])].filter((key) => {
        const place = reachable(key), had = held.get(key);
        return !place || place.state === "signed-out" || (had && !sameServer(place, had));
      });
      // The session leaves this computer's server now; what is asked of the server it was made at follows.
      const before = owed;
      return Promise.all(gone.map(closeServer)).then(() => (before.length ? settleOwed() : undefined)).then(() => sweepLeftovers());
    },
    /** This window's sign-in at that place may have ended: its session goes if it has. */
    recheck,
    /** Whether a session is open now (tests and the log). */
    open: (place = CLOUD) => (place === CLOUD ? session !== null : held.has(place)),
  };
}
