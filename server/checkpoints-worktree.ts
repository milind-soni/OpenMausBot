// Serialization and collection yielding shared across per-bot shadow repos targeting the same workspace folder.

const worktreeKey = (worktree: string) => (process.platform === "win32" ? worktree.toLowerCase() : worktree);

function waitForTurn(prev: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return prev;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<void>((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => { signal.removeEventListener("abort", onAbort); resolveWait(); };
    prev.then(done, done);
  });
}

// One heavy worktree/GC git operation at a time per canonical folder across bots sharing that workspace.
const worktreeChains = new Map<string, Promise<void>>();

/** Runs `fn` after earlier operations on the same canonical workspace settle, honoring `signal` while queued. */
export function serializeWorktree<T>(worktree: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const key = worktreeKey(worktree);
  const prev = worktreeChains.get(key) ?? Promise.resolve();
  let releaseSlot!: () => void;
  const slot = new Promise<void>((resolveSlot) => { releaseSlot = resolveSlot; });
  worktreeChains.set(key, slot);
  const cleanup = () => {
    releaseSlot();
    if (worktreeChains.get(key) === slot) worktreeChains.delete(key);
  };
  return waitForTurn(prev, signal).then(
    async () => {
      try {
        signal?.throwIfAborted();
        return await fn();
      } finally {
        cleanup();
      }
    },
    (err) => {
      prev.then(cleanup, cleanup);
      throw err;
    },
  );
}

const collectingWorktrees = new Map<string, string>();
const yieldedBySibling = new Map<string, Set<string>>();
const activeForeground = new Map<string, number>();

/** Removes any pending sibling-resume mark when `shadow` releases its own collection on `worktree`. */
export function clearYielded(shadow: string, worktree: string): void {
  const wtKey = worktreeKey(worktree);
  const yielded = yieldedBySibling.get(wtKey);
  if (!yielded) return;
  yielded.delete(shadow);
  if (yielded.size === 0) yieldedBySibling.delete(wtKey);
}

/** Drops queued sibling-resume entries (matching `match`, or all entries) when quiescing or shutting down. */
export function dropYielded(match?: (shadow: string) => boolean): void {
  if (!match) {
    yieldedBySibling.clear();
    return;
  }
  for (const [wtKey, yielded] of yieldedBySibling) {
    for (const shadow of yielded) if (match(shadow)) yielded.delete(shadow);
    if (yielded.size === 0) yieldedBySibling.delete(wtKey);
  }
}

/** Records `shadow` as actively collecting on `worktree` so sibling snapshots can yield it. */
export function trackCollection(shadow: string, worktree: string): void {
  collectingWorktrees.set(shadow, worktreeKey(worktree));
}

/** Stops tracking `shadow`'s finished or aborted collection. */
export function untrackCollection(shadow: string): void {
  collectingWorktrees.delete(shadow);
}

/** Aborts active sibling collections on `worktree` (`abort` returns true when it aborted a live controller)
 * and holds their resumption until all overlapping foreground operations on `worktree` finish. */
export function yieldSiblings(shadow: string, worktree: string, abort: (other: string) => boolean): void {
  const wtKey = worktreeKey(worktree);
  activeForeground.set(wtKey, (activeForeground.get(wtKey) ?? 0) + 1);
  for (const [other, entryKey] of collectingWorktrees) {
    if (other === shadow || entryKey !== wtKey) continue;
    if (!abort(other)) continue;
    let set = yieldedBySibling.get(wtKey);
    if (!set) {
      set = new Set();
      yieldedBySibling.set(wtKey, set);
    }
    set.add(other);
  }
}

/** Releases one foreground hold on `worktree` and returns sibling shadow paths to resume once none remain. */
export function takeYielded(worktree: string): string[] {
  const wtKey = worktreeKey(worktree);
  const remaining = (activeForeground.get(wtKey) ?? 1) - 1;
  if (remaining > 0) {
    activeForeground.set(wtKey, remaining);
    return [];
  }
  activeForeground.delete(wtKey);
  const siblings = yieldedBySibling.get(wtKey);
  if (!siblings) return [];
  yieldedBySibling.delete(wtKey);
  return [...siblings];
}
