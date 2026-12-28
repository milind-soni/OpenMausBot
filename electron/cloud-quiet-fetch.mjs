// Background requests never wake a sleeping Cloud. Every request this app's main process sends through its session
// (Files, lending, the rail's inbox counts, the window's looks at its home, the bots-in-two-places link, ...) goes
// through `quietFetch`: one marked background (`x-omb-background: 1`, cloud-power.mjs BACKGROUND_HEADERS) to a Cloud whose
// plan sleeps is sent only when that Cloud is known awake (cloud-power.mjs `confirmedAwake`: a fresh word from the Admin,
// or the Cloud itself answering or holding a call open just now). A Cloud the Admin says is asleep gets its own "going to
// sleep" answer without being reached, which every caller already treats as "stay quiet"; one whose word can't be
// confirmed (the Admin slow or failing) gets a passing failure, so its callers try again later as for any failure, and
// nothing is held for it. A request not marked background is someone's own action and goes as before: it may wake the
// Cloud, as it should.
//
// Nothing is kept of a request but its origin, for the moments it was open or last answered.
import { CONFIRM_FRESH_MS, asleepAnswer, asleepResponse, confirmedAwake, unconfirmedResponse } from "./cloud-power.mjs";

const BACKGROUND = "x-omb-background";

/** The request's `x-omb-background` header, whatever shape its headers come in. */
export function markedBackground(input, init) {
  const headers = init?.headers ?? (typeof input === "object" && input && "headers" in input ? input.headers : null);
  if (!headers) return false;
  if (typeof headers.get === "function") return headers.get(BACKGROUND) === "1";
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  return entries.some(([name, value]) => String(name).toLowerCase() === BACKGROUND && String(value) === "1");
}

const originOf = input => {
  try { return new URL(typeof input === "string" || input instanceof URL ? String(input) : input?.url).origin; } catch { return null; }
};

/**
 * `fetch`: the session's own (or set by `install`). `mine()`: My Cloud's origin, whose gate (`gate`, cloud-power.mjs) also
 * holds its "going to sleep" answers. `wordOf(origin)`: the Admin's word on another Cloud of the person's own (the Clouds
 * list's `power`), null for one whose plan doesn't sleep. `read`: the session (`verifiedAt()`, `refresh()`), as the gate's.
 */
export function createQuietCloudFetch({ fetch = null, mine = () => null, gate = null, wordOf = () => null, read = gate?.read ?? null, now = Date.now, log = () => {} }) {
  let send = fetch;
  /** Each of the other Clouds: when it last answered, and how many calls to it are open now (`knownAwake`'s proof). */
  const seen = new Map();
  const sleeps = origin => (origin === mine() ? Boolean(gate) : wordOf(origin) !== null);
  const proved = origin => { const at = seen.get(origin); return Boolean(at && (at.open > 0 || now() - at.answered < CONFIRM_FRESH_MS)); };
  /** Background work may call the Cloud at `origin` now. */
  async function awakeAt(origin) {
    if (origin && origin === mine()) return gate ? gate.awakeNow() : true;
    if (!origin || wordOf(origin) === null) return true;
    return confirmedAwake({ word: () => wordOf(origin), read, proved: proved(origin), now });
  }
  /** The Admin says it sleeps (or My Cloud's gate holds its "going to sleep"), as opposed to a word not confirmed. */
  const saysAsleep = origin => (origin === mine() ? Boolean(gate?.asleep()) : wordOf(origin)?.state !== "awake");
  /** A call to `origin` is open until the returned end: proof it is awake meanwhile. */
  const opened = origin => {
    if (origin === mine()) return gate?.opened?.() ?? (() => {});
    const at = seen.get(origin) ?? { open: 0, answered: -Infinity };
    at.open++;
    seen.set(origin, at);
    if (seen.size > 100) seen.delete(seen.keys().next().value);
    let ended = false;
    return () => { if (!ended) { ended = true; at.open--; } };
  };
  async function quietFetch(input, init) {
    // `wakes: true`: a background-marked call a person asked for just now (opening My Cloud), so it is sent as it is.
    if (init && "wakes" in init) { const { wakes, ...rest } = init; if (wakes === true) return send(input, rest); init = rest; }
    const origin = originOf(input);
    if (!origin || !sleeps(origin) || !markedBackground(input, init)) return send(input, init);
    if (!(await awakeAt(origin))) {
      if (!saysAsleep(origin)) return unconfirmedResponse();
      if (origin === mine()) gate?.hold();
      return asleepResponse();
    }
    const end = opened(origin);
    let response;
    try { response = await send(input, init); } finally { end(); }
    if (response && !asleepAnswer(response) && response.status < 500) {
      if (origin === mine()) gate?.answered?.();
      else if (seen.has(origin)) seen.get(origin).answered = now();
    }
    return response;
  }
  return {
    fetch: quietFetch,
    awakeAt,
    /** Every request through `session.fetch` from now on goes through `quietFetch`: callers that take the session, and
     * callers given an arrow around its `fetch`, alike. */
    install(session) {
      if (!session?.fetch || session.fetch.quiet) return;
      try {
        const own = session.fetch.bind(session);
        session.fetch = Object.assign((input, init) => quietFetch(input, init), { quiet: true });
        send = own;
        if (session.fetch.quiet !== true) log("cloud power: background calls are not held back from a sleeping Cloud (the session's fetch could not be wrapped)");
      } catch (error) {
        log(`cloud power: background calls are not held back from a sleeping Cloud (${error?.message ?? error})`);
      }
    },
  };
}
