// Serialization and collection yielding shared across per-bot shadow repos targeting the same workspace folder.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Longer than one git call. An interrupted `git gc` or repack leaves `tmp_pack_*` files that `git gc --prune` never
 * removes, and they are not loose objects, so a collection is never owed for them. The next snapshot deletes only the
 * ones no git is still writing. */
export const STALE_PACK_TEMP_MS = 10 * 60 * 1000;

/** Drops pack files an interrupted `git gc` or repack left behind. A file still being written is newer than
 * {@link STALE_PACK_TEMP_MS} and stays. Never throws into the turn. */
export function sweepStalePackTemps(shadow: string, now = Date.now()): void {
  dropPackTemps(shadow, (file) => statSync(file).mtimeMs <= now - STALE_PACK_TEMP_MS);
}

/** Drops the pack file of a read that was stopped or failed part-way, given the ones there before it: none is being written
 * once that read's git has ended. */
export function dropNewPackTemps(shadow: string, before: readonly string[]): void {
  dropPackTemps(shadow, (file) => !before.includes(file));
}

export function packTemps(shadow: string): string[] {
  const packDir = join(shadow, ".git", "objects", "pack");
  try { return readdirSync(packDir).filter((name) => name.startsWith("tmp_pack_")).map((name) => join(packDir, name)); } catch { return []; }
}

function dropPackTemps(shadow: string, drop: (file: string) => boolean): void {
  for (const file of packTemps(shadow)) {
    try {
      if (drop(file)) rmSync(file, { force: true });
    } catch { /* a git that still holds this file keeps it */ }
  }
}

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

const leftCollections = new Map<string, number>();

/** Whether a turn's end may leave `shadow`'s due collection to the release of its pin. The next message stops a
 * collection that starts there, so without this limit messages with no pause between them would put it off for ever:
 * one turn end in `most` says no, and the collection runs before that turn ends. */
export function leaveCollection(shadow: string, most: number): boolean {
  const left = (leftCollections.get(shadow) ?? 0) + 1;
  leftCollections.set(shadow, left % most);
  return left < most;
}

/** `shadow` was collected: the count of turn ends that left it starts again. */
export function forgetLeftCollection(shadow: string): void {
  leftCollections.delete(shadow);
}

const collectingWorktrees = new Map<string, string>();
const yieldedBySibling = new Map<string, Set<string>>();
const activeForeground = new Map<string, number>();
const quiescingPrefixes = new Map<string, number>();

/** Returns whether `shadow` belongs to a bot currently draining inside `quiet()`. */
export function isQuiescing(shadow: string): boolean {
  for (const prefix of quiescingPrefixes.keys()) if (shadow.startsWith(prefix)) return true;
  return false;
}

/** Marks `prefix` as quiescing and returns a releaser for `quiet()`'s `finally` block. */
export function beginQuiescing(prefix: string): () => void {
  quiescingPrefixes.set(prefix, (quiescingPrefixes.get(prefix) ?? 0) + 1);
  return () => {
    const left = (quiescingPrefixes.get(prefix) ?? 1) - 1;
    if (left > 0) quiescingPrefixes.set(prefix, left);
    else quiescingPrefixes.delete(prefix);
  };
}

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

function recordYielded(wtKey: string, shadow: string): void {
  let set = yieldedBySibling.get(wtKey);
  if (!set) {
    set = new Set();
    yieldedBySibling.set(wtKey, set);
  }
  set.add(shadow);
}

/** Aborts active sibling collections on `worktree` (`abort` returns true when it aborted a live controller)
 * and holds their resumption until all overlapping foreground operations on `worktree` finish. */
export function yieldSiblings(shadow: string, worktree: string, abort: (other: string) => boolean): void {
  const wtKey = worktreeKey(worktree);
  activeForeground.set(wtKey, (activeForeground.get(wtKey) ?? 0) + 1);
  for (const [other, entryKey] of collectingWorktrees) {
    if (other === shadow || entryKey !== wtKey) continue;
    if (!abort(other)) continue;
    recordYielded(wtKey, other);
  }
}

/** Returns whether any foreground checkpoint operation currently holds `worktree`. */
export function hasForeground(worktree: string): boolean {
  return (activeForeground.get(worktreeKey(worktree)) ?? 0) > 0;
}

/** Defers `shadow` into the worktree's pending-resume set while foreground operations hold `worktree`. */
export function deferYielded(shadow: string, worktree: string): boolean {
  if (!hasForeground(worktree)) return false;
  recordYielded(worktreeKey(worktree), shadow);
  return true;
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
