// The one rule for a bot's conversation lists (docs/design/threads-in-sqlite.md, section 13): which state a
// conversation is in, which list shows it, the order of a list, and the cursor a paged list continues from.
//
// What reads it today: `nextOpenThread`, `orderedThreadList` and `isSnoozed` (moved here from wire.ts, unchanged) are
// used by the server and the clients. Everything about settling by time (`threadState`, `listedThreads`) and the
// cursor is used by nothing yet: no list, unread count or automation reads it, and the SQLite load-compare does not
// check against it. A paged list is the first reader.

/** A conversation idle this long, with no guard holding, counts as settled. Derived on read; nothing writes it. */
export const SETTLED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** `deleted` exists only once a folder keeps deleted rows (`deletedAt`); nothing writes that field today. */
export type ThreadState = "open" | "settled" | "archived" | "deleted";

export interface ThreadListCandidate {
  threadId: string;
  createdAt?: number;
  lastThreadOrderAt?: number;
  pinned?: boolean;
  archivedAt?: number;
  closedAt?: number;
  closedBy?: unknown;
  deletedAt?: number;
  routineRunId?: string;
  openedBy?: unknown;
  snoozedUntil?: number;
}

/** What keeps an idle conversation from settling by time, besides `pinned`. Being viewed on a device is never one. */
export interface ThreadListGuards {
  /** Thread ids with a running turn. */
  running?: ThreadIds;
  /** Thread ids waiting on a person's approval or answer, or on teammates. */
  waiting?: ThreadIds;
  /** Thread ids with an armed check-back, wait, or handed-off work. */
  armed?: ThreadIds;
}

/** A set of thread ids, or anything that can say whether it holds one. */
export type ThreadIds = Pick<ReadonlySet<string>, "has">;

export interface ListedThreads<T extends ThreadListCandidate> {
  /** The main list: open conversations, without the ones today's list also leaves out (opened by a bot, snoozed). */
  main: T[];
  /** Every open conversation, the main list's and the ones it leaves out. */
  open: T[];
  /** Listed under "Ended": closed by a bot or a person, or idle past `SETTLED_AFTER_MS` with no guard. */
  settled: T[];
  archived: T[];
  /** Conversations an automation's run made. They are in none of the lists above, in any state. */
  runs: T[];
}

/** The time a list sorts by. 0 when the record has neither time, or holds something that is not a time (text, a
 * negative number): such a record sorts last and never settles by time. */
export function threadOrderAt(task: Pick<ThreadListCandidate, "lastThreadOrderAt" | "createdAt">): number {
  const at: unknown = task.lastThreadOrderAt ?? task.createdAt;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : 0;
}

/** The order clients draw a list they hold whole: pinned first, newest first, then the order given. */
export function orderedThreadList<T extends { pinned?: boolean; lastThreadOrderAt?: number; createdAt?: number }>(tasks: readonly T[]): T[] {
  return tasks
    .map((task, index) => ({ task, index }))
    .sort((a, b) => {
      const pin = Number(b.task.pinned === true) - Number(a.task.pinned === true);
      if (pin) return pin;
      const recency = (b.task.lastThreadOrderAt ?? b.task.createdAt ?? 0) - (a.task.lastThreadOrderAt ?? a.task.createdAt ?? 0);
      if (recency) return recency;
      return a.index - b.index;
    })
    .map((entry) => entry.task);
}

/** 0 is the "until new activity" sentinel. The event stream never drops an expired snooze, so check the clock too. */
export const isSnoozed = (task: Pick<ThreadListCandidate, "snoozedUntil">, now = Date.now()): boolean =>
  task.snoozedUntil !== undefined && (task.snoozedUntil === 0 || task.snoozedUntil > now);

type MainListCandidate = Pick<ThreadListCandidate, "routineRunId" | "archivedAt" | "closedBy" | "openedBy" | "snoozedUntil" | "pinned">;

/** Whether today's main list shows it: not a run's, not archived, and pinned or neither closed, opened by a bot, nor
 * snoozed. Time plays no part here; `listedThreads` adds that. */
export function inMainList(task: MainListCandidate, now = Date.now()): boolean {
  if (task.routineRunId || task.archivedAt !== undefined) return false;
  return task.pinned === true || !(task.closedBy || task.openedBy || isSnoozed(task, now));
}

type OpenThreadCandidate = MainListCandidate & Pick<ThreadListCandidate, "lastThreadOrderAt" | "createdAt">;

/** The top row of the bot's thread list, so deleting the open thread never pulls a hidden one into view. */
export function nextOpenThread<T extends OpenThreadCandidate>(tasks: readonly T[], now = Date.now()): T | undefined {
  const own = tasks.filter((task) => !task.routineRunId);
  const open = own.filter((task) => task.archivedAt === undefined);
  const listed = open.filter((task) => inMainList(task, now));
  return [listed, open, own].map((candidates) => orderedThreadList(candidates)[0]).find((task) => task !== undefined);
}

/** Whether any guard holds for the conversation. */
export function isGuarded(threadId: string, guards?: ThreadListGuards): boolean {
  if (!guards) return false;
  return Boolean(guards.running?.has(threadId) || guards.waiting?.has(threadId) || guards.armed?.has(threadId));
}

/**
 * The state of one conversation at `now`.
 * - Pinned is always open, even when a bot or a person closed it: pinning is the opt-out from settling.
 * - A guard keeps an idle conversation open; it does not reopen one that was closed.
 * - A record with no time at all is never settled by time, since its age is unknown.
 * `now` must be one clock for everyone who has to agree: the server passes its own. A client that computes this with
 * its own clock can disagree with another device near the seven-day line.
 */
export function threadState(task: ThreadListCandidate, now: number, guards?: ThreadListGuards): ThreadState {
  if (task.deletedAt !== undefined) return "deleted";
  if (task.archivedAt !== undefined) return "archived";
  if (task.pinned === true) return "open";
  if (task.closedAt !== undefined || task.closedBy !== undefined) return "settled";
  const orderAt = threadOrderAt(task);
  const idle = orderAt > 0 && now - orderAt > SETTLED_AFTER_MS;
  return idle && !isGuarded(task.threadId, guards) ? "settled" : "open";
}

export function isThreadSettled(task: ThreadListCandidate, now: number, guards?: ThreadListGuards): boolean {
  return threadState(task, now, guards) === "settled";
}

/** Where a paged list stands: the last conversation a page ended on. It names the conversation, never a position, so
 * it means the same whether the list is built from memory or from rows, and whatever was created or deleted since. */
export interface ThreadListCursor {
  pinned: boolean;
  orderAt: number;
  threadId: string;
}

export function threadListCursor(task: ThreadListCandidate): ThreadListCursor {
  return { pinned: task.pinned === true, orderAt: threadOrderAt(task), threadId: task.threadId };
}

/** The order of every paged list: pinned first, then newest `threadOrderAt`, then thread id ascending (by code unit,
 * which for the ids in use is SQLite's default text order). Unlike `orderedThreadList` it never uses a position. */
export function compareThreadCursors(a: ThreadListCursor, b: ThreadListCursor): number {
  const pin = Number(b.pinned) - Number(a.pinned);
  if (pin) return pin;
  if (a.orderAt !== b.orderAt) return b.orderAt - a.orderAt;
  if (a.threadId === b.threadId) return 0;
  return a.threadId < b.threadId ? -1 : 1;
}

/** `<1 or 0 for pinned>,<order_at>,<thread id>`. */
export function formatThreadCursor(cursor: ThreadListCursor): string {
  return `${cursor.pinned ? 1 : 0},${cursor.orderAt},${cursor.threadId}`;
}

/** Null for anything that is not a cursor `formatThreadCursor` wrote. */
export function parseThreadCursor(raw: string): ThreadListCursor | null {
  const parts = raw.split(",");
  if (parts.length !== 3) return null;
  const [pinned, order, threadId] = parts as [string, string, string];
  if (pinned !== "0" && pinned !== "1") return null;
  // The number as `formatThreadCursor` writes it: digits, a fraction, and an exponent for a very large one.
  if (!/^\d+(\.\d+)?(e\+\d+)?$/.test(order) || !/^[\w-]+$/.test(threadId)) return null;
  const orderAt = Number(order);
  return Number.isFinite(orderAt) ? { pinned: pinned === "1", orderAt, threadId } : null;
}

/** Sorted for a paged list; see `compareThreadCursors`. */
export function sortedForPaging<T extends ThreadListCandidate>(tasks: readonly T[]): T[] {
  return tasks
    .map((task) => ({ task, cursor: threadListCursor(task) }))
    .sort((a, b) => compareThreadCursors(a.cursor, b.cursor))
    .map((entry) => entry.task);
}

/** The conversations of a sorted list that come strictly after `cursor`. */
export function afterThreadCursor<T extends ThreadListCandidate>(sorted: readonly T[], cursor: ThreadListCursor): T[] {
  return sorted.filter((task) => compareThreadCursors(threadListCursor(task), cursor) > 0);
}

/**
 * Every conversation of one owner, sorted into its list. Each one lands in exactly one of `open`, `settled`,
 * `archived` and `runs` (a deleted one in none), so the four together are the whole set; `main` is the part of `open`
 * that today's main list shows.
 */
export function listedThreads<T extends ThreadListCandidate>(tasks: readonly T[], now: number, guards?: ThreadListGuards): ListedThreads<T> {
  const open: T[] = [];
  const settled: T[] = [];
  const archived: T[] = [];
  const runs: T[] = [];
  for (const task of tasks) {
    const state = threadState(task, now, guards);
    if (state === "deleted") continue;
    if (task.routineRunId !== undefined) runs.push(task);
    else if (state === "archived") archived.push(task);
    else if (state === "settled") settled.push(task);
    else open.push(task);
  }
  const sortedOpen = sortedForPaging(open);
  return {
    main: sortedOpen.filter((task) => inMainList(task, now)),
    open: sortedOpen,
    settled: sortedForPaging(settled),
    archived: sortedForPaging(archived),
    runs: sortedForPaging(runs),
  };
}
