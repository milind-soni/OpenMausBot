// A cloud computer is created with an eight-hour lifetime (`ttlSeconds`): the provider stops it by itself at its
// `archiveAfter`, so one that every stop path forgot stops costing. That deadline counts from the create or the last
// resume, never from use (the provider's auto-stop docs), so a computer kept on by a routine that runs every few minutes
// (cloud-computer-power.ts) reached it mid-work and was stopped under a running routine. While a computer is used and the
// provider's own deadline for it (read with it: boat-wake.ts deadlineOf) is within RENEW_WITHIN_MS, its lifetime is renewed:
// the deadline becomes now plus eight hours. A computer that stops being used, or whose Cloud stops, still stops by itself
// within the eight hours. Nothing is sent for a computer whose deadline was never read, or is far off. A relay or account
// that does not take the renewal (an older Cloud relay, a trial account's shorter auto-stop) leaves the computer as it was;
// a relay that does not know it is not asked again by this process.
import * as boat from "./boat.ts";
import { deadlineOf, noteDeadline } from "./boat-wake.ts";
import type { AppConfig } from "./config.ts";

export const LIFETIME_SECONDS = 8 * 60 * 60;
/** Renewed once its deadline is this close: well before it, at any use, however rare. */
export const RENEW_WITHIN_MS = 2 * 60 * 60_000;
/** One renewal per computer in this long at most, whatever its answer. */
const RENEW_GAP_MS = 10 * 60_000;

export function createBoatLifetime(deps: { cfg(): AppConfig; log(line: string): void; now?: () => number; deadline?: (boxId: string) => number | null }) {
  const now = deps.now ?? Date.now;
  const deadline = deps.deadline ?? deadlineOf;
  const tried = new Map<string, number>();
  let unsupported = false;
  return {
    /** The owner's computer was used now: its lifetime is renewed when its deadline is near. Never throws. */
    async used(owner: string): Promise<void> {
      const boxId = boat.boatIdOf(owner), at = now();
      const until = boxId ? deadline(boxId) : null;
      if (unsupported || !boxId || until === null || until - at > RENEW_WITHIN_MS || at - (tried.get(boxId) ?? -Infinity) < RENEW_GAP_MS) return;
      tried.set(boxId, at);
      try {
        const answer = await boat.boatFetch(deps.cfg(), `/sandboxes/${boxId}`, { method: "PATCH", body: JSON.stringify({ ttlSeconds: LIFETIME_SECONDS }), signal: AbortSignal.timeout(20_000) });
        const body = await answer.json().catch(() => null) as { code?: unknown; error?: { code?: unknown }; sandbox?: unknown; box?: unknown } | null;
        if (answer.ok) { noteDeadline(body?.sandbox ?? body?.box ?? null); deps.log(`cloud computer ${owner}: its lifetime was renewed for eight hours`); return; }
        const code = body?.error?.code ?? body?.code;
        // The relay before this change takes only a name on a plan's computer.
        if (answer.status === 400 && code === "invalid_name") { unsupported = true; deps.log("cloud computers: the relay does not renew a computer's lifetime; each stops by itself eight hours after it was made or woken"); return; }
        deps.log(`cloud computer ${owner}: its lifetime was not renewed (${answer.status}${typeof code === "string" ? ` ${code}` : ""})`);
      } catch (error) {
        deps.log(`cloud computer ${owner}: its lifetime was not renewed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
