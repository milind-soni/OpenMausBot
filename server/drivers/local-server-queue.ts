// One model request at a time to each model server on this machine or network, unless the server's openai-compat
// config raises `localConcurrency`. llama.cpp (b12110, --kv-unified) gives its slots one shared KV cache: requests
// that each fit a slot's window can fill it together, and it then cancels every request in flight. Servers without
// that failure mode — oMLX batches concurrently through mlx-lm's BatchGenerator behind a paged KV cache, as do vLLM
// and recent builds — can set `localConcurrency` to their configured max_concurrent_requests instead of paying for
// the serialization.
const AT_ONCE = 1;

interface Server { running: number; waiting: Array<() => void> }

const servers = new Map<string, Server>();

const keyOf = (url: string) => {
  try { return new URL(url).origin; } catch { return url; }
};

/** Waits for the server at `url` to be free; the release lets the next request go and does nothing when called again.
 * `atOnce` raises the per-origin slot count past the conservative default (e.g. `localConcurrency` for a server that
 * handles concurrent requests itself, like oMLX). */
export async function localServerTurn(url: string, signal?: AbortSignal, atOnce: number = AT_ONCE): Promise<() => void> {
  signal?.throwIfAborted();
  const key = keyOf(url);
  const server = servers.get(key) ?? { running: 0, waiting: [] };
  servers.set(key, server);
  if (server.running < Math.max(1, atOnce)) server.running += 1;
  else {
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener("abort", leave); resolve(); };
      const leave = () => {
        server.waiting.splice(server.waiting.indexOf(go), 1);
        reject(signal!.reason);
      };
      server.waiting.push(go);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = server.waiting.shift();
    if (next) next();
    else if (--server.running === 0) servers.delete(key);
  };
}
