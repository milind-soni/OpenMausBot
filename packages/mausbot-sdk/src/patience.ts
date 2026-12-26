import type { MausBotError } from "./index.js";

/** Without a free place the server still answers at once when there is news, so asking this often is enough. */
const NO_PLACE_PAUSE_S = 5;
const LONGEST_PAUSE_S = 10;
const LONGEST_OUTAGE_MS = 120_000;

function rest(seconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, seconds * 1000);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Whether the same request may be answered later: a limit, a server or proxy in trouble, or no answer at all.
 * A server that has just started refuses with 403 `unavailable` until it knows its bots' AI. */
const canPass = ({ status = 0, code }: Partial<MausBotError>) => code === "unavailable" || status === 429 || status < 400 || status >= 500;

/** Repeats a read while the server has no place for it to wait, and through a short outage once it has worked. */
export function patient(signal?: AbortSignal) {
  let worked = false, tries = 0, failingSince: number | undefined;
  return async function read<T>(ask: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const answer = await ask();
        worked = true;
        tries = 0;
        failingSince = undefined;
        return answer;
      } catch (error) {
        const refusal = error as Partial<MausBotError>;
        let pause = NO_PLACE_PAUSE_S;
        if (refusal.code === "watch_limit") {
          // The server is there and knows the key, so an outage that follows is a new one.
          worked = true;
          tries = 0;
          failingSince = undefined;
        } else {
          failingSince ??= Date.now();
          pause = Math.max(refusal.retryAfter ?? Math.min(2 ** tries++, LONGEST_PAUSE_S), 1);
          if (!worked || !canPass(refusal) || Date.now() + pause * 1000 - failingSince > LONGEST_OUTAGE_MS) throw error;
        }
        await rest(pause, signal);
      }
    }
  };
}
