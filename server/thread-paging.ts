// A bot's conversations in pages, for a client that asks (docs/design/threads-in-sqlite.md, section 13, "Lists and
// paging"): the first page a snapshot carries, the later pages, title search and the unread total. Which list a
// conversation is in, the order and the cursor come from the shared rule (packages/phone-protocol/src/thread-list.ts);
// nothing here decides them again. The lists are built from memory: every conversation is still held there.
import {
  afterThreadCursor, formatThreadCursor, isGuarded, listedThreads, sortedForPaging, threadListCursor, threadState,
  type ThreadListCandidate, type ThreadListCursor, type ThreadListGuards,
} from "../shared/wire.ts";

/** How many settled conversations the first page carries, newest first. */
export const DEFAULT_SETTLED_PREVIEW = 25;
export const DEFAULT_THREAD_PAGE_LIMIT = 50;
export const MAX_THREAD_PAGE_LIMIT = 200;

export type PagedThreadState = "open" | "settled" | "archived";

/** A conversation as the viewer's snapshot carries it: the fields the lists read. */
export interface PageableTask extends ThreadListCandidate {
  title?: string;
  unread?: boolean;
  /** Set while the person's own "mark as unread" on it holds. */
  heldUnread?: string;
  busy?: boolean;
  waitingForTeammates?: boolean;
  /** "waiting-on-you": a card in it rests on the person. */
  activity?: string;
}

export interface BotThreadCounts {
  open: number;
  settled: number;
  archived: number;
  /** An automation's run conversations: in none of the three lists, and no route pages them yet. */
  runs: number;
  /** Settled conversations the first page does not carry. */
  settledMore: number;
}

export interface ThreadPageResult<T> {
  threads: T[];
  /** The `before` of the next page; null on the last one. */
  nextBefore: string | null;
  hasMore: boolean;
  /** How many conversations the whole list holds for this viewer now: the state and the search applied, the cursor
   * not. It is counted afresh on every request, so it can differ between two pages. */
  total: number;
}

/** The guards a caller knows of, joined with what each conversation says of itself: `busy`, `waitingForTeammates`, and
 * an `activity` of waiting on the person. */
export function guardsWith(tasks: readonly PageableTask[], known?: ThreadListGuards): ThreadListGuards {
  const busy = new Set<string>();
  const waiting = new Set<string>();
  for (const task of tasks) {
    if (task.busy === true) busy.add(task.threadId);
    if (task.waitingForTeammates === true || task.activity === "waiting-on-you") waiting.add(task.threadId);
  }
  return {
    running: { has: (threadId) => busy.has(threadId) || known?.running?.has(threadId) === true },
    waiting: { has: (threadId) => waiting.has(threadId) || known?.waiting?.has(threadId) === true },
    ...(known?.armed ? { armed: known.armed } : {}),
  };
}

/** Counts toward the bot's unread mark, as the store counts it: not a run's, not archived. */
const countsAsUnread = (task: PageableTask): boolean =>
  task.unread === true && !task.routineRunId && task.archivedAt === undefined && task.deletedAt === undefined;

export interface FirstPageOptions {
  /** Conversations sent whatever their state: the bot's selected one and its main chat. */
  keep?: ReadonlyArray<string | undefined>;
  now?: number;
  guards?: ThreadListGuards;
  settledLimit?: number;
}

/**
 * A bot's conversations for `GET /api/bots?threads=page`, in the order given:
 * - every open one (a pinned one is always open);
 * - the newest `settledLimit` settled ones;
 * - whatever its state or age: a running one, one waiting on a person or on teammates, one with armed work, an unread
 *   one, a pinned one, and those in `keep`.
 * The counts say how much of each list there is, and `settledMore` how many settled ones were not sent.
 */
export function pageBotTasks<T extends PageableTask>(tasks: readonly T[], options: FirstPageOptions = {}): { tasks: T[]; threadCounts: BotThreadCounts } {
  const now = options.now ?? Date.now();
  const guards = guardsWith(tasks, options.guards);
  const listed = listedThreads(tasks, now, guards);
  const preview = listed.settled.slice(0, options.settledLimit ?? DEFAULT_SETTLED_PREVIEW);
  const sent = new Set<string>([...listed.open, ...preview].map((task) => task.threadId));
  const keep = new Set(options.keep);
  for (const task of [...listed.settled, ...listed.archived, ...listed.runs]) {
    if (task.pinned === true || countsAsUnread(task) || keep.has(task.threadId) || isGuarded(task.threadId, guards)) sent.add(task.threadId);
  }
  return {
    tasks: tasks.filter((task) => sent.has(task.threadId)),
    threadCounts: {
      open: listed.open.length,
      settled: listed.settled.length,
      archived: listed.archived.length,
      runs: listed.runs.length,
      settledMore: listed.settled.filter((task) => !sent.has(task.threadId)).length,
    },
  };
}

/**
 * A bot's conversations for a client that asked for no finished automation runs (`?runs=active`), in the order given:
 * every conversation that is not a run's, and the runs still running, waiting on a person or on teammates, with armed
 * work, marked unread by the person or pinned, and those in `keep`. A run nobody has opened is not one to keep: on a
 * Team Cloud that is nearly every run, for every person, and no list or count shows a run as unread (`countsAsUnread`). `threadCounts` comes only with a list that lacks something, and says so:
 * a list without it is whole, and a run it does not name is gone. No ordinary conversation is left out here, so
 * `settledMore` is 0.
 */
export function withoutFinishedRuns<T extends PageableTask>(tasks: readonly T[], options: FirstPageOptions = {}): { tasks: T[]; threadCounts: BotThreadCounts } | null {
  const guards = guardsWith(tasks, options.guards);
  const keep = new Set(options.keep);
  const sent = tasks.filter((task) => !task.routineRunId || task.heldUnread !== undefined || task.pinned === true || keep.has(task.threadId)
    // A run parked until a computer frees up is neither busy nor waiting on the person. One that ended on an error is over.
    || (task.activity !== undefined && task.activity !== "idle" && task.activity !== "dead") || isGuarded(task.threadId, guards));
  if (sent.length === tasks.length) return null;
  const now = options.now ?? Date.now();
  const threadCounts: BotThreadCounts = { open: 0, settled: 0, archived: 0, runs: 0, settledMore: 0 };
  for (const task of tasks) {
    const state = task.routineRunId ? "runs" : threadState(task, now, guards);
    if (state !== "deleted") threadCounts[state] += 1;
  }
  return { tasks: sent, threadCounts };
}

export interface ThreadPageOptions {
  /** Absent: the settled list, or with `query` every list at once. */
  state?: PagedThreadState;
  before?: ThreadListCursor | null;
  limit?: number;
  /** Matched against the title only, as the viewer sees it, ignoring case. */
  query?: string | null;
  now?: number;
  guards?: ThreadListGuards;
}

/** One page of `GET /api/bots/:id/threads`. An automation's run conversations are in no list, searched or not. */
export function listPagedThreads<T extends PageableTask>(tasks: readonly T[], options: ThreadPageOptions = {}): ThreadPageResult<T> {
  const limit = Math.min(MAX_THREAD_PAGE_LIMIT, Math.max(1, options.limit ?? DEFAULT_THREAD_PAGE_LIMIT));
  const query = options.query?.trim().toLowerCase() ?? "";
  const listed = listedThreads(tasks, options.now ?? Date.now(), guardsWith(tasks, options.guards));
  let pool: T[];
  if (options.state) pool = listed[options.state];
  else if (query) pool = sortedForPaging([...listed.open, ...listed.settled, ...listed.archived]);
  else pool = listed.settled;
  if (query) pool = pool.filter((task) => (task.title ?? "").toLowerCase().includes(query));
  const rest = options.before ? afterThreadCursor(pool, options.before) : pool;
  const threads = rest.slice(0, limit);
  const hasMore = rest.length > limit;
  const last = threads.at(-1);
  return {
    threads,
    nextBefore: hasMore && last ? formatThreadCursor(threadListCursor(last)) : null,
    hasMore,
    total: pool.length,
  };
}

/** The conversations behind the bot's unread mark, as this viewer's snapshot marks them. */
export function unreadThreadTotals<T extends PageableTask>(tasks: readonly T[]): { total: number; threadIds: string[] } {
  const threadIds = tasks.filter(countsAsUnread).map((task) => task.threadId);
  return { total: threadIds.length, threadIds };
}
