// Finding a bot's thread by its id, and counting its busy threads, without scanning its whole list once per thread.
// A bot that routines or webhooks drive opens a thread for every run, so it can hold thousands; the capacity check
// runs on every scheduler tick and every webhook call, and asking about each thread with a scan was quadratic.

/** Thread id to position, per tasks list. A list edited in place keeps its entry, so every hit is checked. */
const positions = new WeakMap<readonly { threadId: string }[], Map<string, number>>();

function index(tasks: readonly { threadId: string }[]): Map<string, number> {
  const at = new Map<string, number>();
  // The first task with an id wins, as `find` returns it.
  for (let i = 0; i < tasks.length; i++) if (!at.has(tasks[i]!.threadId)) at.set(tasks[i]!.threadId, i);
  positions.set(tasks, at);
  return at;
}

/** The same task `tasks.find((task) => task.threadId === threadId)` returns. A hit whose task moved rebuilds the index and
 * an id it doesn't know is looked for in full, so an out-of-date index costs time, never a different answer. */
export function taskIn<T extends { threadId: string }>(tasks: readonly T[] | undefined, threadId: string): T | undefined {
  if (!tasks) return undefined;
  const known = positions.get(tasks);
  const at = known?.get(threadId);
  if (at !== undefined && tasks[at]?.threadId === threadId) return tasks[at];
  if (known && at === undefined) {
    const found = tasks.find((task) => task.threadId === threadId);
    if (found) index(tasks);
    return found;
  }
  const fresh = index(tasks).get(threadId);
  return fresh === undefined ? undefined : tasks[fresh];
}

/** Threads holding one of the bot's slots: busy, or claimed while a turn is being set up, and that `counts` keeps. Busy is
 * read from the thread's first task, as a lookup by id reads it, so a repeated id counts as it always did. */
export function busyThreads<T extends { threadId: string; busy?: boolean }>(tasks: readonly T[], claimed: { has(threadId: string): boolean }, counts: (task: T) => boolean): number {
  let busy = 0;
  for (const task of tasks) if ((taskIn(tasks, task.threadId)?.busy === true || claimed.has(task.threadId)) && counts(task)) busy++;
  return busy;
}
