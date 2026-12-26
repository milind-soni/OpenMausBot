import { setImmediate as nextTurn } from "node:timers/promises";

/** How long the server reads in one go before it answers others. */
const SLICE_MS = 25;

/** Goes through what a long answer is about to need, only to have it read: in slices, letting the server answer others in
 * between, so that the answer, made in one go afterwards, finds it in memory. One caller after another: however many ask
 * at once, others wait for one slice at a time, and what the first had read is there for the rest. A step that fails is
 * left to the answer itself. `over`: whether nobody waits for this answer any more, asked before each slice. */
export function createReadAhead({ sliceMs = SLICE_MS, pause = () => nextTurn(), now = () => performance.now() }: { sliceMs?: number; pause?(): Promise<unknown>; now?(): number } = {}) {
  let last: Promise<void> = Promise.resolve();
  return (steps: Iterable<unknown>, over: () => boolean = () => false): Promise<void> => {
    last = last.then(async () => {
      if (over()) return;
      let started = now();
      for (const _read of steps) {
        if (now() - started < sliceMs) continue;
        await pause();
        if (over()) return;
        started = now();
      }
    }).catch(() => {}).then(async () => { await pause(); });
    return last;
  };
}
