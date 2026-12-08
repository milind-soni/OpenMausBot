// Server-side thread list paging, title search, and unread totals (docs/design/threads-in-sqlite.md, section 13, PR 18).
// Keeps non-paging clients unchanged while letting opt-in clients (?threads=page) load open + newest 25 settled threads
// up front and page settled/archived threads, title search, and unread counts on demand.

export const SETTLED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SETTLED_PREVIEW = 25;
export const DEFAULT_THREAD_PAGE_LIMIT = 50;
export const MAX_THREAD_PAGE_LIMIT = 200;

export type PagedThreadState = "open" | "settled" | "archived";

export interface PageableTask {
  threadId: string;
  title?: string;
  createdAt?: number;
  lastThreadOrderAt?: number;
  pinned?: boolean;
  archivedAt?: number;
  closedAt?: number;
  closedBy?: unknown;
  deletedAt?: number;
  routineRunId?: string;
  unread?: boolean;
}

export interface ThreadPagingGuards {
  running?: ReadonlySet<string>;
  waiting?: ReadonlySet<string>;
  armed?: ReadonlySet<string>;
}

export interface BotThreadCounts {
  open: number;
  settled: number;
  archived: number;
  settledMore: number;
}

export interface ThreadPageResult<T> {
  threads: T[];
  nextBefore: string | null;
  hasMore: boolean;
  total: number;
}

interface Indexed<T> {
  task: T;
  orderAt: number;
  seq: number;
}

function orderAtOf(task: PageableTask): number {
  return task.lastThreadOrderAt ?? task.createdAt ?? 0;
}

function isSettled(task: PageableTask, now: number, guards?: ThreadPagingGuards): boolean {
  if (task.closedAt !== undefined || task.closedBy !== undefined) return true;
  if (task.pinned === true) return false;
  if (guards?.running?.has(task.threadId) || guards?.waiting?.has(task.threadId) || guards?.armed?.has(task.threadId)) return false;
  return now - orderAtOf(task) > SETTLED_AFTER_MS;
}

function compareIndexed<T extends PageableTask>(a: Indexed<T>, b: Indexed<T>): number {
  const pinDiff = Number(b.task.pinned === true) - Number(a.task.pinned === true);
  if (pinDiff !== 0) return pinDiff;
  const orderDiff = b.orderAt - a.orderAt;
  if (orderDiff !== 0) return orderDiff;
  return a.seq - b.seq;
}

function bucketTasks<T extends PageableTask>(tasks: readonly T[], now: number, guards?: ThreadPagingGuards) {
  const open: Indexed<T>[] = [];
  const settled: Indexed<T>[] = [];
  const archived: Indexed<T>[] = [];
  for (let seq = 0; seq < tasks.length; seq++) {
    const task = tasks[seq]!;
    if (task.deletedAt !== undefined) continue;
    const item: Indexed<T> = { task, orderAt: orderAtOf(task), seq };
    if (task.archivedAt !== undefined) {
      archived.push(item);
      continue;
    }
    if (task.routineRunId !== undefined) continue;
    if (isSettled(task, now, guards)) settled.push(item);
    else open.push(item);
  }
  open.sort(compareIndexed);
  settled.sort(compareIndexed);
  archived.sort(compareIndexed);
  return { open, settled, archived };
}

/** Projects a bot's thread list for `GET /api/bots?threads=page`: all open/pinned threads, the active thread, and the
 * newest `settledLimit` (25) settled threads, plus counts of the rest. */
export function pageBotTasks<T extends PageableTask>(
  tasks: readonly T[],
  activeThreadId: string | undefined,
  now = Date.now(),
  guards?: ThreadPagingGuards,
  settledLimit = DEFAULT_SETTLED_PREVIEW,
): { tasks: T[]; threadCounts: BotThreadCounts } {
  const { open, settled, archived } = bucketTasks(tasks, now, guards);
  const kept = new Set<string>();
  const out: T[] = [];
  for (const item of open) {
    kept.add(item.task.threadId);
    out.push(item.task);
  }
  const settledSlice = settled.slice(0, settledLimit);
  for (const item of settledSlice) {
    if (!kept.has(item.task.threadId)) {
      kept.add(item.task.threadId);
      out.push(item.task);
    }
  }
  if (activeThreadId && !kept.has(activeThreadId)) {
    const active = tasks.find((t) => t.threadId === activeThreadId && t.deletedAt === undefined);
    if (active) out.push(active);
  }
  return {
    tasks: out,
    threadCounts: {
      open: open.length,
      settled: settled.length,
      archived: archived.length,
      settledMore: Math.max(0, settled.length - settledSlice.length),
    },
  };
}

export function parseBeforeCursor(raw: string | null | undefined): { orderAt: number; seq: number } | null | "invalid" {
  if (!raw) return null;
  const parts = raw.split(",");
  if (parts.length !== 2) return "invalid";
  const orderAt = Number(parts[0]);
  const seq = Number(parts[1]);
  if (!Number.isFinite(orderAt) || !Number.isInteger(seq) || seq < 0) return "invalid";
  return { orderAt, seq };
}

/** Cursor-paginated list (and optional title search) for `GET /api/bots/:id/threads`. */
export function listPagedThreads<T extends PageableTask>(
  tasks: readonly T[],
  options: {
    state?: PagedThreadState;
    before?: { orderAt: number; seq: number } | null;
    limit?: number;
    query?: string | null;
    now?: number;
    guards?: ThreadPagingGuards;
  } = {},
): ThreadPageResult<T> {
  const now = options.now ?? Date.now();
  const limit = Math.min(MAX_THREAD_PAGE_LIMIT, Math.max(1, options.limit ?? DEFAULT_THREAD_PAGE_LIMIT));
  const query = options.query?.trim().toLowerCase() ?? "";

  let pool: Indexed<T>[];
  if (query && !options.state) {
    // Search across all non-deleted threads (open, settled, archived) when no state filter is specified.
    pool = [];
    for (let seq = 0; seq < tasks.length; seq++) {
      const task = tasks[seq]!;
      if (task.deletedAt !== undefined) continue;
      pool.push({ task, orderAt: orderAtOf(task), seq });
    }
    pool.sort(compareIndexed);
  } else {
    const buckets = bucketTasks(tasks, now, options.guards);
    const state = options.state ?? "settled";
    pool = state === "open" ? buckets.open : state === "archived" ? buckets.archived : buckets.settled;
  }

  if (query) {
    pool = pool.filter((item) => (item.task.title ?? "").toLowerCase().includes(query));
  }

  const total = pool.length;
  const filtered = options.before
    ? pool.filter((item) => item.orderAt < options.before!.orderAt || (item.orderAt === options.before!.orderAt && item.seq > options.before!.seq))
    : pool;

  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const last = page.at(-1);
  const nextBefore = hasMore && last ? `${last.orderAt},${last.seq}` : null;

  return {
    threads: page.map((item) => item.task),
    nextBefore,
    hasMore,
    total,
  };
}

/** Server-computed unread totals across all visible non-archived, non-deleted, non-routine threads. */
export function unreadThreadTotals<T extends PageableTask>(tasks: readonly T[]): { total: number; threadIds: string[] } {
  const threadIds: string[] = [];
  for (const task of tasks) {
    if (task.deletedAt !== undefined || task.archivedAt !== undefined || task.routineRunId !== undefined) continue;
    if (task.unread) threadIds.push(task.threadId);
  }
  return { total: threadIds.length, threadIds };
}
