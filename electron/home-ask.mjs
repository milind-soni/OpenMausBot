// The person's own ask for a place (home-window.mjs): opening it, Try again, Wake it now, the window coming to the front.
// While it lasts, the window's restarts and its own looks again are the person's, so a Cloud still starting is looked at
// as soon as it answers; and one ask asks the Admin to wake My Cloud once, however often the opening restarts meanwhile.
import { asleepAnswer, BACKGROUND_HEADERS, WAKING_SIGNED_IN_MS } from "./cloud-power.mjs";

/** An ask lasts this long while the Admin says My Cloud is still waking (a stopped Cloud boots in about 20 s, at times more). */
export const ASK_WAKING_MS = 90_000;

/** `word()`: the Admin's word on My Cloud's power (cloud-account.mjs `power`). `wakeHome()`: the Admin's wake. */
export function createHomeAsk({ now = Date.now, word = () => null, wakeHome = async () => null } = {}) {
  let askedAt = -Infinity, wake = null;
  return {
    /** The person asked just now. The window's own restarts and looks never call this, so they never make an ask last longer. */
    asked() { askedAt = now(); },
    /** Still the person's ask: within WAKING_SIGNED_IN_MS of it, or up to ASK_WAKING_MS while the Admin says My Cloud is waking. */
    personal() {
      const age = now() - askedAt;
      return age < WAKING_SIGNED_IN_MS || (age < ASK_WAKING_MS && word()?.state === "waking");
    },
    /** Asks the Admin to wake My Cloud for this ask: one request per ask, and an opening that restarts meanwhile waits for it. */
    wake() {
      if (wake?.at !== askedAt) {
        const entry = { at: askedAt, done: false };
        entry.work = Promise.resolve().then(wakeHome).finally(() => { entry.done = true; });
        wake = entry;
      }
      return wake.work;
    },
    /** This ask's wake was asked and has ended: if My Cloud is still asleep, it failed, and only another ask tries again. */
    tried: () => wake?.at === askedAt && wake.done,
  };
}

export function homeProbes(cookieFetch, lookMs) {
  /** `background`: nobody asked just now, so main's session sends it only to a Cloud known awake; a person's own look goes at
   * once (`wakes`, cloud-quiet-fetch.mjs). Either way it never counts as someone using the Cloud. */
  async function answers(origin, background, signal) {
    try {
      const response = await cookieFetch(`${origin}/api/health`, { credentials: "include", cache: "no-store", redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(lookMs)]), headers: { accept: "application/json", ...BACKGROUND_HEADERS }, ...(background ? {} : { wakes: true }) });
      await response.body?.cancel?.().catch(() => {});
      if (asleepAnswer(response)) return "asleep";
      // A 5xx is an answer: this computer reached it, and something there is failing (a restart, an update).
      return response.type === "opaqueredirect" || response.status < 500 ? "yes" : "failing";
    } catch { return "no"; }
  }
  /** The window's own session there: `{ expiresAt }` (null when the server names no end), or null when it has none. */
  async function sessionAt(origin, timeoutMs, signal) {
    try {
      const response = await cookieFetch(`${origin}/api/auth/session`, { credentials: "include", cache: "no-store", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
      const body = response.ok ? await response.json() : null;
      return body?.kind === "session" ? { expiresAt: Number.isSafeInteger(body.expiresAt) ? body.expiresAt : null } : null;
    } catch { return null; }
  }
  const signedInAt = async (origin, timeoutMs, signal) => !signal?.aborted && Boolean(await sessionAt(origin, timeoutMs, signal));
  return { answers, sessionAt, signedInAt };
}
