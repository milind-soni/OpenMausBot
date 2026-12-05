import type { Message } from "./store";

export const PREFETCH_DELAY_MS = 50;
export const PREFETCH_AT_ONCE = 2;
export const PREFETCH_KEEP_MS = 30_000;
export const PREFETCH_MAX_PAGES = 20;

export interface PrefetchedPage { messages: Message[]; hasMore?: boolean; activeLeafId?: string | null }
interface Kept { page: PrefetchedPage; at: number }

export interface ThreadPrefetchHost {
  read: (threadId: string, signal: AbortSignal) => Promise<PrefetchedPage>;
  /** Whether this conversation may be read ahead now: the switch is on, it is this server's own, the link is not metered. */
  allowed: (ownerId: string, threadId: string) => boolean;
  now: () => number;
  later: (run: () => void, ms: number) => () => void;
}

/**
 * Reads a sidebar conversation's newest page once the pointer or focus has rested on it for `PREFETCH_DELAY_MS`: one
 * read per conversation, `PREFETCH_AT_ONCE` at a time, the rest waiting their turn. Leaving before the read lands cancels
 * it, unless the conversation is being opened. Pages are kept `PREFETCH_KEEP_MS`, at most `PREFETCH_MAX_PAGES`.
 */
export function createThreadPrefetch(host: ThreadPrefetchHost) {
  const kept = new Map<string, Kept>();
  const waiting = new Map<string, () => void>();
  const queued: string[] = [];
  const reading = new Map<string, AbortController>();
  const wanted = new Set<string>();
  const listeners = new Set<() => void>();
  const owners = new Map<string, string>();

  const fresh = (threadId: string) => {
    const entry = kept.get(threadId);
    if (entry && host.now() - entry.at <= PREFETCH_KEEP_MS) return entry;
    if (entry) kept.delete(threadId);
    return undefined;
  };
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const keep = (threadId: string, page: PrefetchedPage) => {
    kept.delete(threadId);
    kept.set(threadId, { page, at: host.now() });
    for (const oldest of kept.keys()) {
      if (kept.size <= PREFETCH_MAX_PAGES) break;
      kept.delete(oldest);
    }
    changed();
  };
  const next = () => {
    while (reading.size < PREFETCH_AT_ONCE && queued.length > 0) start(queued.shift()!);
  };
  function start(threadId: string) {
    const owner = owners.get(threadId);
    if (owner === undefined || fresh(threadId) || reading.has(threadId) || !host.allowed(owner, threadId)) return;
    const controller = new AbortController();
    reading.set(threadId, controller);
    host.read(threadId, controller.signal).then((page) => {
      if (!controller.signal.aborted) keep(threadId, page);
    }, () => {}).finally(() => {
      if (reading.get(threadId) === controller) reading.delete(threadId);
      next();
    });
  }

  return {
    /** The pointer entered, or focus reached, a conversation's row. */
    intend(ownerId: string, threadId: string) {
      if (waiting.has(threadId) || reading.has(threadId) || queued.includes(threadId) || fresh(threadId)) return;
      if (!host.allowed(ownerId, threadId)) return;
      owners.set(threadId, ownerId);
      waiting.set(threadId, host.later(() => {
        waiting.delete(threadId);
        queued.push(threadId);
        next();
      }, PREFETCH_DELAY_MS));
    },
    /** The pointer or focus left the row. */
    leave(threadId: string) {
      waiting.get(threadId)?.();
      waiting.delete(threadId);
      const at = queued.indexOf(threadId);
      if (at >= 0) queued.splice(at, 1);
      if (!wanted.has(threadId)) reading.get(threadId)?.abort();
    },
    /** The conversation is being opened: a read in flight is kept. */
    want(threadId: string) {
      wanted.add(threadId);
      return () => void wanted.delete(threadId);
    },
    /** A kept page still fresh, the same object each time while it is. */
    peek(threadId: string): PrefetchedPage | undefined {
      return fresh(threadId)?.page;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Drops everything: the page's place or person changed. */
    clear() {
      for (const cancel of waiting.values()) cancel();
      for (const controller of reading.values()) controller.abort();
      waiting.clear();
      reading.clear();
      queued.length = 0;
      kept.clear();
      changed();
    },
    reading: () => reading.size,
  };
}

export type ThreadPrefetch = ReturnType<typeof createThreadPrefetch>;
