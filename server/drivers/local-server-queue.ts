// One model request at a time to each model server on this machine or network. llama.cpp's slots share one KV cache by
// default (--kv-unified), so two requests that each fit a slot's window can fill it together, and it then cancels every
// request in flight; Ollama and LM Studio queue a second request themselves, so waiting here costs them nothing.
const AT_ONCE = 1;

interface Server { running: number; waiting: Array<() => void> }

const servers = new Map<string, Server>();

const keyOf = (url: string) => {
  try { return new URL(url).origin; } catch { return url; }
};

/** Waits for the server at `url` to be free; the release lets the next request go and does nothing when called again. */
export async function localServerTurn(url: string, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  const key = keyOf(url);
  const server = servers.get(key) ?? { running: 0, waiting: [] };
  servers.set(key, server);
  if (server.running < AT_ONCE) server.running += 1;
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

