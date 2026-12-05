export const STALE_CHUNK_KEY = "omb.stale-chunk-reload";
export const STALE_CHUNK_WINDOW_MS = 60_000;

export type StaleChunkDeps = {
  now: () => number;
  read: () => string | null;
  write: (value: string) => void;
  remove: () => void;
  reload: () => void;
};

function sessionDeps(): StaleChunkDeps {
  return {
    now: () => Date.now(),
    read: () => sessionStorage.getItem(STALE_CHUNK_KEY),
    write: (value) => { sessionStorage.setItem(STALE_CHUNK_KEY, value); },
    remove: () => { sessionStorage.removeItem(STALE_CHUNK_KEY); },
    reload: () => location.reload(),
  };
}

/**
 * A failed dynamic import, from a chunk the server no longer serves: asks the event's handler to reload once.
 * Returns false when this tab already reloaded within the window, so the browser keeps showing the error page
 * instead of reloading forever against a chunk that is really gone.
 */
export function guardStaleChunk(event: Event, deps: StaleChunkDeps = sessionDeps()): boolean {
  let last = Number.NaN;
  try { last = Number(deps.read()); } catch { }
  const age = deps.now() - last;
  if (Number.isFinite(last) && last > 0 && age >= 0 && age < STALE_CHUNK_WINDOW_MS) return false;
  try { deps.write(String(deps.now())); } catch { }
  event.preventDefault();
  deps.reload();
  return true;
}

/** Watches Vite's preload error for the life of the document; the listener is never removed. */
export function startStaleChunkGuard(deps?: StaleChunkDeps): void {
  window.addEventListener("vite:preloadError", (event) => { guardStaleChunk(event, deps); });
}
