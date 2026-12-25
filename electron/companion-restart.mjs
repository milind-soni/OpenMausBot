/**
 * Starts the phone link again after its companion process died. Each restart waits longer than the one before, and the
 * wait carries over from crash to crash: a companion that dies soon after every start runs out of attempts instead of
 * looping at the shortest wait for ever.
 */
export const COMPANION_RESTART_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000, 60_000]);
/** A companion that ran this long before it died was working: the next crash starts at the first delay again. */
export const COMPANION_HEALTHY_MS = 5 * 60_000;

/**
 * `start` resolves with the companion's state (a failed start carries `error`) and throws when a policy refuses it,
 * which is never retried. `wanted` is asked again right before every start. `down` runs at once on a crash, before
 * anything else; `restarted` runs after a restart that worked; `settled` runs whenever recovery begins, succeeds or
 * ends, so what follows from the state (such as keeping the computer awake) can be brought up to date.
 */
export function createCompanionRecovery({
  start,
  wanted,
  down = () => {},
  restarted = () => {},
  settled = () => {},
  log = () => {},
  delaysMs = COMPANION_RESTART_DELAYS_MS,
  healthyMs = COMPANION_HEALTHY_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let used = 0;
  let timer = null;
  let attempting = false;
  /** Changes on every crash and every `cancel()`: a restart still under way from before it is no longer ours. */
  let owner = 0;

  const release = () => {
    owner += 1;
    attempting = false;
    if (timer) clearTimer(timer);
    timer = null;
  };

  const schedule = () => {
    if (!wanted()) {
      log("companion restart: not needed any more");
    } else if (used >= delaysMs.length) {
      log(`companion restart: giving up after ${delaysMs.length} attempts; turn the phone link on again or restart the app`);
    } else {
      const delay = delaysMs[used];
      used += 1;
      log(`companion restart: trying again in ${Math.round(delay / 1000)}s (${used} of ${delaysMs.length})`);
      timer = setTimer(() => void attempt(), delay);
    }
    settled();
  };

  const attempt = async () => {
    timer = null;
    if (!wanted()) {
      log("companion restart: not needed any more");
      return settled();
    }
    const mine = owner;
    attempting = true;
    let state = null;
    let refused = false;
    try {
      state = await start();
    } catch (error) {
      refused = true;
      log(`companion restart: not allowed: ${error?.message ?? error}`);
    }
    // The person started or stopped the phone link meanwhile, or this companion has already died and been counted.
    if (mine !== owner) return;
    attempting = false;
    if (refused) return settled();
    if (state?.enabled !== true || state.error) {
      log(`companion restart failed: ${state?.error ?? "it did not start"}`);
      return schedule();
    }
    log("companion restart: running again");
    restarted();
    settled();
  };

  return {
    /** A restart is waiting or under way. */
    get active() {
      return attempting || timer !== null;
    },
    /** For the companion's lifecycle listener, which runs synchronously on exit. */
    exited({ expected, pid, uptimeMs = 0 }) {
      if (expected) return;
      log(`owned companion exited unexpectedly pid=${pid ?? "unknown"}`);
      down();
      release();
      if (uptimeMs >= healthyMs) used = 0;
      schedule();
    },
    /** The person (or the app quitting) started or stopped the phone link: that decision stands, with a fresh count. */
    cancel() {
      release();
      used = 0;
    },
  };
}
