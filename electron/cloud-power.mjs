// A Cloud on a plan that sleeps when idle. Fly starts a sleeping machine for any request through its proxy, so this
// app's background work (Files, lending, the window's own looks) never calls a sleeping Cloud: not while the Admin says
// it sleeps, not after it answered that it is going to sleep, and not on an awake word the Admin may have overtaken since
// (`confirmedAwake`). Only the person's own action, or the Admin's schedule, wakes it. Without the session's
// `cloud.power` and without such an answer, nothing here acts.

export const CLOUD_POWER_HEADER = "x-omb-cloud-power";
/** The home never counts a request with this header as the person using My Cloud. */
export const BACKGROUND_HEADERS = Object.freeze({ "x-omb-background": "1" });
/** Longer than the home's own "going to sleep" state (120 s): a sleep that never came stops holding work back. */
export const ASLEEP_HOLD_MS = 150_000;
export const SIGNED_IN_MS = 5_000;
/** A Cloud stopped rather than suspended takes about 20 s to answer. */
export const WAKING_SIGNED_IN_MS = 30_000;
export const WAKING_SHOWN_AFTER_MS = 1_500;
/** Background work calls a Cloud whose plan sleeps only on a word this fresh: the session read from the Admin this recently,
 * or an answer from that Cloud itself this recently. An older "awake" may be out of date (the Admin puts a home to sleep
 * between two reads of the session), so the session is read again first. */
export const CONFIRM_FRESH_MS = 5_000;
/** A read of the session that takes longer than this confirms nothing. */
export const CONFIRM_READ_MS = 4_000;
/** Background work that could not get a fresh word looks again this much later, never in a tight loop. */
export const CONFIRM_RETRY_MS = 30_000;

export class CloudAsleepError extends Error {
  constructor() {
    super("My Cloud is asleep.");
    this.name = "CloudAsleepError";
  }
}

/** My Cloud's answer to a held or new background call while it goes to sleep. */
export const asleepAnswer = response => response?.status === 503 && response.headers?.get?.(CLOUD_POWER_HEADER) === "asleep";

/** The answer a background call gets, without reaching the Cloud, when its word can't be confirmed (`createQuietCloudFetch`):
 * the same as the Cloud's own "going to sleep" answer, so every caller already knows what to do with it. */
export const asleepResponse = () => new Response(JSON.stringify({ error: "asleep" }), { status: 503, headers: { "content-type": "application/json", [CLOUD_POWER_HEADER]: "asleep" } });

const settleWithin = (work, ms, setTimer, clearTimer) => new Promise(resolve => {
  const timer = setTimer(resolve, ms);
  timer?.unref?.();
  Promise.resolve().then(work).catch(() => {}).finally(() => { clearTimer(timer); resolve(); });
});

/** The answer a background call gets, without reaching the Cloud, when its word couldn't be confirmed either way (the Admin
 * didn't answer in time, or is in its wait after failures): a passing failure, never "asleep", so nothing is held for it. */
export const unconfirmedResponse = () => new Response(JSON.stringify({ error: "unconfirmed" }), { status: 503, headers: { "content-type": "application/json", [CLOUD_POWER_HEADER]: "unconfirmed" } });

/** Whether the Cloud whose word is `word()` is known awake this moment, with nothing read: no word, or "awake" read from the
 * session within CONFIRM_FRESH_MS, or proved by the Cloud itself (`proved`: it answered that recently, or a call to it is
 * open now: a Cloud agreeing to sleep ends its open calls with "asleep" first). */
export function knownAwake({ word, read = null, proved = false, now = Date.now, freshMs = CONFIRM_FRESH_MS }) {
  const said = word();
  if (!said) return true;
  return said.state === "awake" && (!read || proved || now() - (read.verifiedAt() ?? -Infinity) < freshMs);
}

/**
 * Whether background work may call the Cloud whose word is `word()` now: `knownAwake`, or else the session read again
 * (`read.refresh()`, waited for CONFIRM_READ_MS at most) says awake. A read that fails or is late confirms nothing, and none
 * is made while the account waits after failed reads (`read.failingUntil()`). Without `read`, the last word decides, as
 * before. A word that says asleep or waking is never read again here: the account's own reads follow it.
 */
export async function confirmedAwake({ word, read = null, proved = false, now = Date.now, freshMs = CONFIRM_FRESH_MS, readMs = CONFIRM_READ_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (knownAwake({ word, read, proved, now, freshMs })) return true;
  if (word()?.state !== "awake" || (read.failingUntil?.() ?? 0) > now()) return false;
  await settleWithin(() => read.refresh(), readMs, setTimer, clearTimer);
  return knownAwake({ word, read, now, freshMs });
}

/** `power()`: the Admin's last word (`{ state, since, sleeps }`) or null. `wanted()`: background work waits for My Cloud.
 * `read`: the session (`verifiedAt()`, `refresh()`), for `awakeNow` and for the end of a hold; without it a hold ends after
 * `holdMs` by itself, as before. */
export function createCloudPowerGate({ power = () => null, wanted = () => true, now = Date.now, holdMs = ASLEEP_HOLD_MS, setTimer = setTimeout, clearTimer = clearTimeout, read = null } = {}) {
  let held = null, timer = null, napping = new AbortController(), answeredAt = -Infinity, open = 0;
  const waiters = new Set();
  const release = () => {
    held = null;
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  function asleep() {
    const current = power();
    if (held && ((current && current.state !== "asleep" && current.since !== held.since) || (!read && now() - held.at >= holdMs))) release();
    return Boolean(held) || current?.state === "asleep";
  }
  /** The hold ran out. With the session to read, it ends only on a fresh word, whatever that word is (asleep, it keeps
   * background work quiet by itself); a read that fails keeps the hold and tries again CONFIRM_RETRY_MS later. */
  const holdEnded = () => {
    timer = null;
    if (!held) return;
    if (!read) { changed(); return; }
    if ((read.failingUntil?.() ?? 0) > now()) { timer = setTimer(holdEnded, CONFIRM_RETRY_MS); timer?.unref?.(); return; }
    void settleWithin(() => read.refresh(), CONFIRM_READ_MS, setTimer, clearTimer).then(() => {
      if (!held || timer !== null) return;
      if (now() - (read.verifiedAt() ?? -Infinity) < CONFIRM_FRESH_MS) { release(); changed(); return; }
      timer = setTimer(holdEnded, CONFIRM_RETRY_MS);
      timer?.unref?.();
    });
  };
  function changed() {
    if (asleep()) {
      if (!napping.signal.aborted) napping.abort(new CloudAsleepError());
      return;
    }
    if (napping.signal.aborted) napping = new AbortController();
    for (const resume of Array.from(waiters)) resume();
  }
  const gate = {
    asleep,
    changed,
    /** Something waits for My Cloud to wake: the session is then read every 15 s. */
    awaiting: () => asleep() && wanted(),
    /** Aborts when My Cloud falls asleep, for a call held open on it. */
    signal: () => napping.signal,
    /** My Cloud answered that it is going to sleep: held until the Admin reports a new power state (its `since`
     *  moves on), the person opens My Cloud, or `holdMs` passes (with `read`: and then a fresh read of the session). */
    hold() {
      if (!held) held = { at: now(), since: power()?.since ?? null };
      if (timer === null) {
        timer = setTimer(holdEnded, holdMs);
        timer?.unref?.();
      }
      changed();
    },
    /** The session, for gates of other Clouds that read the same one (computer-sharing.mjs). */
    read,
    /** My Cloud answered a call from this app (not "going to sleep"): it is awake this moment (`knownAwake`). */
    answered() { answeredAt = now(); },
    /** A call to My Cloud is open (a long-poll, the lending link): it proves My Cloud awake until it ends. Returns its end. */
    opened() {
      open++;
      let ended = false;
      return () => { if (!ended) { ended = true; open--; } };
    },
    /** Known awake this moment with nothing read (`knownAwake`): for work that can simply wait for another time. */
    vouched: () => !asleep() && knownAwake({ word: power, read, proved: open > 0 || now() - answeredAt < CONFIRM_FRESH_MS, now }),
    /** Background work may call My Cloud now: not held, and awake on a fresh word (`confirmedAwake`). */
    async awakeNow() {
      if (asleep()) return false;
      const awake = await confirmedAwake({ word: power, read, proved: open > 0 || now() - answeredAt < CONFIRM_FRESH_MS, now, setTimer, clearTimer });
      return awake && !asleep();
    },
    /** The person opened My Cloud. */
    woke() {
      release();
      changed();
    },
    wait(signal) {
      if (signal?.aborted || !asleep()) return Promise.resolve();
      return new Promise(resolve => {
        const done = () => {
          waiters.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    },
    /** Resolves once background work may call My Cloud (`awakeNow`), or `signal` aborts: waits for a wake while it is
     * asleep, and looks again CONFIRM_RETRY_MS later while its word can't be confirmed. */
    async waitAwake(signal) {
      while (!signal?.aborted) {
        if (await gate.awakeNow()) return;
        if (signal?.aborted) return;
        if (asleep()) { await gate.wait(signal); continue; }
        await new Promise(resolve => {
          const done = () => { clearTimer(pause); signal?.removeEventListener("abort", done); resolve(); };
          const pause = setTimer(done, CONFIRM_RETRY_MS);
          pause?.unref?.();
          signal?.addEventListener("abort", done, { once: true });
        });
      }
    },
  };
  return gate;
}

/** Opening My Cloud: a sleeping one is woken through the Admin first, and its sign-in check waits out a cold start
 *  instead of pairing again. Returns that check's answer. */
export async function openSleepingCloud({ power, wake, signedIn, waking = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!power || power.state === "awake") return signedIn(SIGNED_IN_MS);
  let shown = false;
  const timer = setTimer(() => { shown = true; waking(true); }, WAKING_SHOWN_AFTER_MS);
  try {
    await Promise.resolve().then(wake).catch(() => null);
    return await signedIn(WAKING_SIGNED_IN_MS);
  } finally {
    clearTimer(timer);
    if (shown) waking(false);
  }
}
