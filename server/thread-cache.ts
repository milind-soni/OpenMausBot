import { boxMemory, isSmallBox } from "./box-memory.ts";
import type { BranchEnd } from "./branch-end.ts";
import type { ThreadRows } from "./message-db.ts";
import type { OpenCardPath } from "./open-card-path.ts";
import type { Message } from "./store.ts";

export interface ThreadState extends ThreadRows {
  linear: boolean;
}

export function isLinearPath(state: ThreadState, leaf = state.activeLeafId): boolean {
  return state.linear && !!leaf && state.messages.at(-1)?.id === leaf;
}

/** A conversation nobody read or wrote for this long gives its parsed transcript back; the next read reloads it from messages.db. */
export const THREAD_IDLE_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 60_000;
/** Parsed transcripts kept in memory at most, as approxBytes counts them (string length, about half what V8 holds for
 * them): 256 MB, 48 MB on a small box; OMB_THREAD_CACHE_MB overrides. Past it the least recently used go first, but never
 * a busy conversation's, the one just read, or one read in the last few seconds. */
export function threadCacheMaxBytes(env: Record<string, string | undefined> = process.env, small: boolean = isSmallBox(boxMemory().bytes)): number {
  const configured = Number(env.OMB_THREAD_CACHE_MB);
  return (configured > 0 ? configured : small ? 48 : 256) * 1024 * 1024;
}
export const THREAD_CACHE_MAX_BYTES = threadCacheMaxBytes();
const MIN_RESIDENCY_MS = 5_000;

/** About what a value holds: its strings' lengths and a few bytes per field. Walks fields, never copies text. */
export function approxBytes(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (value === null || typeof value !== "object" || depth > 8) return 8;
  let bytes = 16;
  if (Array.isArray(value)) for (const item of value) bytes += approxBytes(item, depth + 1);
  else for (const key in value) bytes += key.length + approxBytes((value as Record<string, unknown>)[key], depth + 1);
  return bytes;
}

/** Of the transcripts' budget, what the branches kept for open cards may hold, and what the ends kept for unread marks may. */
const KEPT_PATHS_SHARE = 1 / 16;

interface Entry { state: ThreadState; usedAt: number; bytes: number }

export class ThreadCache {
  private entries = new Map<string, Entry>();
  private sweptAt = Date.now();
  private nextBudgetRetryAt = 0;
  private bytes = 0;
  /** Branches read for open cards of conversations that are not loaded: the least recently used first. */
  private paths = new Map<string, { path: OpenCardPath; usedAt: number }>();
  private pathBytes = 0;
  /** The ends of branches (branch-end.ts) of conversations that are not loaded: the least recently used first. */
  private ends = new Map<string, BranchEnd>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly busyThreadIds: () => ReadonlySet<string>;
  private readonly maxBytes: number;

  constructor(busyThreadIds: () => ReadonlySet<string>, maxBytes = THREAD_CACHE_MAX_BYTES) {
    this.busyThreadIds = busyThreadIds;
    this.maxBytes = maxBytes;
  }

  get(threadId: string): ThreadState | undefined {
    const now = Date.now();
    this.sweep(now);
    const entry = this.entries.get(threadId);
    if (!entry) return undefined;
    // Last in the map is the most recently used.
    entry.usedAt = now;
    this.entries.delete(threadId);
    this.entries.set(threadId, entry);
    // A burst of loads or busy turns can defer every eviction. Reads must
    // retry once those protections expire, even when no transcript grows.
    if (now >= this.nextBudgetRetryAt) this.shrink(threadId);
    return entry.state;
  }

  /** The transcript if it is loaded, without that counting as a use of it: a look at its last lines, which every frame
   * takes, does not keep the whole of it in memory. */
  peek(threadId: string): ThreadState | undefined {
    return this.entries.get(threadId)?.state;
  }

  /** Rows stored without a parentId chain onto the row before them. */
  load(threadId: string, rows: ThreadRows): ThreadState {
    const { messages } = rows;
    let prev: string | null = null;
    let linear = true;
    let bytes = 0;
    for (const m of messages) {
      if (m.parentId === undefined) m.parentId = prev;
      if (!m.id || m.parentId !== prev) linear = false;
      prev = m.id;
      bytes += approxBytes(m);
    }
    const state = { messages, activeLeafId: rows.activeLeafId || prev, linear };
    this.delete(threadId);
    this.entries.set(threadId, { state, usedAt: Date.now(), bytes });
    this.bytes += bytes;
    this.shrink(threadId);
    this.arm();
    return state;
  }

  /** A cached transcript gained `added` (and lost `removed`, a message it replaced). */
  grew(threadId: string, added: Message, removed?: Message): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    const { state } = entry;
    if (removed) {
      if (added.id !== removed.id || added.parentId !== removed.parentId) state.linear = false;
    } else if (added.parentId !== (state.messages.at(-2)?.id ?? null)) {
      state.linear = false;
    }
    const change = approxBytes(added) - (removed ? approxBytes(removed) : 0);
    entry.bytes += change;
    this.bytes += change;
    if (change > 0) this.shrink(threadId);
  }

  keptPath(threadId: string): OpenCardPath | undefined {
    const kept = this.paths.get(threadId);
    if (!kept) return undefined;
    this.paths.delete(threadId);
    this.paths.set(threadId, { path: kept.path, usedAt: Date.now() });
    return kept.path;
  }

  /** The most a branch of this conversation may hold to be kept. Branches in use keep their room: were they dropped for
   * each other, every look at all of them would read them all again. */
  roomForPath(threadId: string): number {
    const idleBefore = Date.now() - THREAD_IDLE_MS;
    let room = this.maxBytes * KEPT_PATHS_SHARE - this.pathBytes;
    const own = this.paths.get(threadId);
    if (own && own.usedAt > idleBefore) room += own.path.bytes;
    for (const { path, usedAt } of this.paths.values()) {
      if (usedAt > idleBefore) break;
      room += path.bytes;
    }
    return room;
  }

  /** Stays until the transcript is loaded, which every change to it does first, or deleted, or until it is idle and its
   * room is needed. False when there is no room. */
  keepPath(threadId: string, path: OpenCardPath): boolean {
    if (path.bytes > this.roomForPath(threadId)) return false;
    this.dropPath(threadId);
    for (const oldest of this.paths.keys()) {
      if (this.pathBytes + path.bytes <= this.maxBytes * KEPT_PATHS_SHARE) break;
      this.dropPath(oldest);
    }
    this.paths.set(threadId, { path, usedAt: Date.now() });
    this.pathBytes += path.bytes;
    return true;
  }

  private dropPath(threadId: string): void {
    this.pathBytes -= this.paths.get(threadId)?.path.bytes ?? 0;
    this.paths.delete(threadId);
  }

  /** The end kept for this conversation, or the one `begin` makes. It stays as a kept path does, and grows as it is read. */
  keptEnd(threadId: string, begin: () => BranchEnd): BranchEnd {
    this.sweep(Date.now());
    const end = this.ends.get(threadId) ?? begin();
    this.ends.delete(threadId);
    this.ends.set(threadId, end);
    return end;
  }

  /** Counted here and not as they grow: they are small, and one dropped too late or read again costs little. */
  private trimEnds(): void {
    let bytes = 0;
    for (const end of this.ends.values()) bytes += end.bytes;
    for (const [threadId, end] of this.ends) {
      if (bytes <= this.maxBytes * KEPT_PATHS_SHARE) break;
      bytes -= end.bytes;
      this.ends.delete(threadId);
    }
  }

  delete(threadId: string): void {
    this.dropPath(threadId);
    this.ends.delete(threadId);
    const entry = this.entries.get(threadId);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(threadId);
    if (!this.entries.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  get size(): number {
    return this.entries.size;
  }

  get approxBytes(): number {
    return this.bytes;
  }

  /** Past the cap the least recently used go, never a protected one; and however large the protected ones (one huge
   * conversation a turn is running in), the others keep a quarter of the cap between them, so they are not read again
   * from messages.db on every look. */
  private shrink(keep: string): void {
    if (this.bytes <= this.maxBytes) return;
    const now = Date.now();
    // Keep repeated reads cheap while every remaining entry is protected.
    this.nextBudgetRetryAt = now + MIN_RESIDENCY_MS;
    const busy = this.busyThreadIds();
    const kept = (threadId: string, entry: Entry) => threadId === keep || busy.has(threadId) || now - entry.usedAt < MIN_RESIDENCY_MS;
    let others = 0;
    for (const [threadId, entry] of this.entries) if (!kept(threadId, entry)) others += entry.bytes;
    for (const [threadId, entry] of this.entries) {
      if (this.bytes <= this.maxBytes || others <= this.maxBytes / 4) break;
      if (kept(threadId, entry)) continue;
      others -= entry.bytes;
      this.delete(threadId);
    }
  }

  /** Idle transcripts go on a timer too, not only when another is read: a quiet server gives them back. */
  private arm(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(Date.now()), SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  private sweep(now: number): void {
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    this.trimEnds();
    let busy: ReadonlySet<string> | undefined;
    for (const [threadId, entry] of this.entries) {
      if (now - entry.usedAt < THREAD_IDLE_MS) continue;
      busy ??= this.busyThreadIds();
      if (!busy.has(threadId)) this.delete(threadId);
    }
  }
}
