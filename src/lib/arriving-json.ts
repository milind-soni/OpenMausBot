/** `AbortSignal.any`, also for a browser without it (Safari before 17.4): settings and sends must not fail there. */
function anyOf(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const joined = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) joined.abort(signal.reason);
    else signal.addEventListener("abort", () => joined.abort(signal.reason), { once: true, signal: joined.signal });
  }
  return joined.signal;
}

export function requestDeadline(signal?: AbortSignal | null, timeoutMs?: number, quietMs?: number) {
  const idle = quietMs === undefined ? null : new AbortController();
  const signals = [signal, timeoutMs === undefined ? null : AbortSignal.timeout(timeoutMs), idle?.signal]
    .filter((entry): entry is AbortSignal => Boolean(entry));
  const combined = signals.length > 1 ? anyOf(signals) : signals[0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => clearTimeout(timer);
  function progress() {
    if (!idle || combined?.aborted) return;
    clear();
    timer = setTimeout(() => idle.abort(new DOMException("Response stopped arriving", "TimeoutError")), quietMs);
  }
  progress();
  async function json(res: Response, writes: boolean) {
    try {
      if (!idle || !res.body) return await res.json();
      progress();
      const stream = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.length) progress();
          controller.enqueue(chunk);
        },
      }), { signal: combined });
      return await new Response(stream).json();
    } catch (error) {
      combined?.throwIfAborted();
      if (writes && res.ok && error instanceof Error && error.name === "TimeoutError") throw error;
      if ((idle || timeoutMs !== undefined) && !(error instanceof SyntaxError)) throw error;
      return {};
    } finally {
      clear();
    }
  }
  return { signal: combined, clear, json };
}
