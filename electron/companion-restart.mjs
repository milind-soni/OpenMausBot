// An unexpected companion exit (a crash) used to leave the phone link down until the app was
// restarted by hand. The start at launch already retries a failed start; a crash after a
// successful start needs the same treatment, with a cap so a crash loop cannot spin forever.
export const COMPANION_RESTART_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000, 60_000]);

/**
 * Restarts after each delay while `wanted()` holds; stops as soon as a restart succeeds.
 * `restart` is expected to return the new state or throw; a throw is a failed attempt, not a
 * crash of the supervisor. Resolves once running, out of attempts, or no longer wanted.
 */
export async function restartCompanionWithBackoff({
  restart,
  wanted,
  log = () => {},
  delaysMs = COMPANION_RESTART_DELAYS_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  for (const [index, delay] of delaysMs.entries()) {
    log(`companion restart: trying again in ${Math.round(delay / 1000)}s (${index + 1} of ${delaysMs.length})`);
    await sleep(delay);
    if (!wanted()) {
      log("companion restart skipped: the companion is no longer wanted");
      return null;
    }
    try {
      const state = await restart();
      log("companion restart: back up");
      return state;
    } catch (error) {
      log(`companion restart failed: ${error?.message ?? error}`);
    }
  }
  log(`companion restart: giving up after ${delaysMs.length} attempts`);
  return null;
}
