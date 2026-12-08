// Shared conversation state, derived settling, and list ordering rules (docs/design/threads-in-sqlite.md, section 13).
// Used by the server, clients, and SQLite load-compare so main list, settled list ("Ended"), and ordering agree.

/** A conversation with no active guard settles automatically after 7 days of inactivity (derived, never written). */
export const SETTLED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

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
}

/** Guards that prevent a thread from settling by inactivity. Presence ("being viewed on another device") is never a guard. */
export interface ThreadListGuards {
  /** Thread ids with a running turn. */
  running?: ReadonlySet<string>;
  /** Thread ids waiting on a person's approval or answer. */
  waiting?: ReadonlySet<string>;
  /** Thread ids with an armed check-back, wait, or handed-off work. */
  armed?: ReadonlySet<string>;
}

export interface ListedThreads<T extends ThreadListCandidate> {
  open: T[];
  settled: T[];
  archived: T[];
}

export function threadOrderAt(task: Pick<ThreadListCandidate, "lastThreadOrderAt" | "createdAt">): number {
  return task.lastThreadOrderAt ?? task.createdAt ?? 0;
}

function isGuarded(threadId: string, guards?: ThreadListGuards): boolean {
  if (!guards) return false;
  return Boolean(guards.running?.has(threadId) || guards.waiting?.has(threadId) || guards.armed?.has(threadId));
}

/** Classifies a thread into one of the four conversation states: open, settled, archived, or deleted. */
export function threadState(task: ThreadListCandidate, now: number, guards?: ThreadListGuards): ThreadState {
  if (task.deletedAt !== undefined) return "deleted";
  if (task.archivedAt !== undefined) return "archived";
  if (task.closedAt !== undefined || task.closedBy !== undefined) return "settled";
  if (task.pinned === true || isGuarded(task.threadId, guards)) return "open";
  if (now - threadOrderAt(task) > SETTLED_AFTER_MS) return "settled";
  return "open";
}

export function isThreadSettled(task: ThreadListCandidate, now: number, guards?: ThreadListGuards): boolean {
  return threadState(task, now, guards) === "settled";
}

function compareListed<T extends ThreadListCandidate>(a: { task: T; seq: number }, b: { task: T; seq: number }): number {
  const pinDiff = Number(b.task.pinned === true) - Number(a.task.pinned === true);
  if (pinDiff !== 0) return pinDiff;
  const orderDiff = threadOrderAt(b.task) - threadOrderAt(a.task);
  if (orderDiff !== 0) return orderDiff;
  return a.seq - b.seq;
}

/**
 * Single definition of a bot's open list, settled ("Ended") list, archived list, and their ordering:
 * pinned first, then `lastThreadOrderAt ?? createdAt` descending, then original list order (`seq`).
 * Excludes deleted threads and routine-run threads from open/settled lists.
 */
export function listedThreads<T extends ThreadListCandidate>(
  tasks: readonly T[],
  now: number,
  guards?: ThreadListGuards,
): ListedThreads<T> {
  const open: Array<{ task: T; seq: number }> = [];
  const settled: Array<{ task: T; seq: number }> = [];
  const archived: Array<{ task: T; seq: number }> = [];

  for (let seq = 0; seq < tasks.length; seq++) {
    const task = tasks[seq]!;
    if (task.deletedAt !== undefined) continue;
    if (task.archivedAt !== undefined) {
      archived.push({ task, seq });
      continue;
    }
    if (task.routineRunId !== undefined) continue;
    if (threadState(task, now, guards) === "settled") settled.push({ task, seq });
    else open.push({ task, seq });
  }

  open.sort(compareListed);
  settled.sort(compareListed);
  archived.sort(compareListed);

  return {
    open: open.map((entry) => entry.task),
    settled: settled.map((entry) => entry.task),
    archived: archived.map((entry) => entry.task),
  };
}
