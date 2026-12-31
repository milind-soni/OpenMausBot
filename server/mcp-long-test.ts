/** How long one request waits for an MCP server's test before it is answered without the result. Clients and proxies on the
 * way give up on a request by themselves: a phone's card answer after 20 seconds, the paired-computer proxy after 30. */
const ANSWER_WITHIN_MS = 8_000;
/** How long a result nobody was waiting for is kept for the request that asks next. */
const KEEP_RESULT_MS = 10_000;

export async function orPending<T>(work: Promise<T>): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"pending">((resolve) => { timer = setTimeout(resolve, ANSWER_WITHIN_MS, "pending"); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tests that outlast one request. The next request with the same `key` joins the test instead of starting another, and a
 * test stops when the connection of the only request waiting for it closes. */
export function createLongTests<T>() {
  const runs = new Map<string, { result: Promise<T>; waiting: number; stop: AbortController }>();
  return async (key: string, closed: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T | "pending"> => {
    const stop = new AbortController();
    const run = runs.get(key) ?? { result: start(stop.signal), waiting: 0, stop };
    const forget = () => { if (runs.get(key) === run) runs.delete(key); };
    if (run.stop === stop) {
      runs.set(key, run);
      const keep = () => { setTimeout(forget, KEEP_RESULT_MS).unref(); };
      run.result.then(keep, keep);
    }
    run.waiting += 1;
    const leave = () => {
      run.waiting -= 1;
      if (run.waiting) return;
      forget();
      run.stop.abort();
    };
    closed.addEventListener("abort", leave, { once: true });
    try {
      const answer = await orPending(run.result);
      if (answer !== "pending") forget();
      return answer;
    } finally {
      closed.removeEventListener("abort", leave);
      if (!closed.aborted) run.waiting -= 1;
    }
  };
}
