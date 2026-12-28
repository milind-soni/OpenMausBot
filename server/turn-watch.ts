// What the gate turns wait at (engine-memory.ts) tells of every turn, to something that only counts them
// (host/cloud-turn-cap.ts).

/** Told as each turn starts and ends, whatever engine it runs on: `person`, whether it is a person's own work. */
export interface TurnWatch { started(threadId: string, person: boolean): void; ended(threadId: string): void }

const LOG_EVERY_MS = 60_000;

/** Runs what tells the watch so that nothing it throws fails a turn or keeps the waiters from being woken. A count that
 * is broken throws on every turn, so it is logged once a minute, not once a turn. */
export function quietWatch(log: (line: string) => void, now: () => number): (say: () => void) => void {
  let logged = -Infinity;
  return (say) => {
    try { say(); } catch (error) {
      const at = now();
      if (at - logged < LOG_EVERY_MS && at >= logged) return;
      logged = at;
      log(`turn watch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}
