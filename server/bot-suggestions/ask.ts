import type { SideJobText } from "../side-jobs.ts";

const MINUTE = 60_000;
const CALL_MS = 3 * MINUTE;
/** A call that hangs, or waits this long for its slot, must not hold up every later tick. */
const GIVE_UP_MS = 10 * MINUTE;

/** One background call with no tools. `may` is asked again when the call leaves the queue: the account was picked before it. */
export async function ask(writer: SideJobText, prompt: string, may: () => boolean): Promise<string> {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(GIVE_UP_MS)]);
  const ended = new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  return Promise.race([writer.generateText(prompt, {
    signal, timeoutMs: CALL_MS,
    started: () => {
      if (!may()) stop.abort();
      stop.signal.throwIfAborted();
    },
  }), ended]);
}
