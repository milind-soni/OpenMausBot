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

export type ThreadOwnerKind = "bot" | "group";

export interface ThreadTaskOwner<Task extends { threadId: string }> {
  id: string;
  tasks?: readonly Task[];
}

interface OwnerHit<Task extends { threadId: string }> {
  kind: ThreadOwnerKind;
  owner: ThreadTaskOwner<Task>;
  at: number;
}

const OWNER_CACHE_MAX = 50_000;

/**
 * Finds the bot(s) or room(s) whose `tasks` list contains `threadId` in O(1) on repeat lookups (such as
 * `Store.noteThreadActivity` on every appended/updated message), avoiding both per-message array allocations and
 * scanning every non-owning bot's tasks list.
 *
 * Self-verifying: a remembered owner is used only while it sits at the same index in the same list and `taskIn` still
 * finds the task there; replacing or resizing either list clears the cache.
 */
export function createThreadOwnerIndex<Task extends { threadId: string }>() {
  const remembered = new Map<string, OwnerHit<Task> | OwnerHit<Task>[]>();
  let lastBots: readonly ThreadTaskOwner<Task>[] | null = null;
  let lastBotsLength = 0;
  let lastGroups: readonly ThreadTaskOwner<Task>[] | null = null;
  let lastGroupsLength = 0;

  return {
    visit(
      bots: readonly ThreadTaskOwner<Task>[],
      groups: readonly ThreadTaskOwner<Task>[],
      threadId: string,
      onMatch: (kind: ThreadOwnerKind, ownerId: string, task: Task) => void,
    ): void {
      if (bots !== lastBots || bots.length !== lastBotsLength || groups !== lastGroups || groups.length !== lastGroupsLength) {
        remembered.clear();
        lastBots = bots;
        lastBotsLength = bots.length;
        lastGroups = groups;
        lastGroupsLength = groups.length;
      }

      const cached = remembered.get(threadId);
      if (cached !== undefined) {
        if (!Array.isArray(cached)) {
          const list = cached.kind === "bot" ? bots : groups;
          if (list[cached.at] === cached.owner) {
            const task = taskIn(cached.owner.tasks, threadId);
            if (task !== undefined) {
              onMatch(cached.kind, cached.owner.id, task);
              return;
            }
          }
        } else {
          const resolved: Array<{ kind: ThreadOwnerKind; ownerId: string; task: Task }> = [];
          let valid = true;
          for (const entry of cached) {
            const list = entry.kind === "bot" ? bots : groups;
            if (list[entry.at] !== entry.owner) { valid = false; break; }
            const task = taskIn(entry.owner.tasks, threadId);
            if (task === undefined) { valid = false; break; }
            resolved.push({ kind: entry.kind, ownerId: entry.owner.id, task });
          }
          if (valid) {
            for (const item of resolved) onMatch(item.kind, item.ownerId, item.task);
            return;
          }
        }
        remembered.delete(threadId);
      }

      const hits: OwnerHit<Task>[] = [];
      for (let i = 0; i < bots.length; i++) {
        const owner = bots[i]!;
        const task = taskIn(owner.tasks, threadId);
        if (task !== undefined) {
          hits.push({ kind: "bot", owner, at: i });
          onMatch("bot", owner.id, task);
        }
      }
      for (let i = 0; i < groups.length; i++) {
        const owner = groups[i]!;
        const task = taskIn(owner.tasks, threadId);
        if (task !== undefined) {
          hits.push({ kind: "group", owner, at: i });
          onMatch("group", owner.id, task);
        }
      }
      if (hits.length === 0) return;
      if (remembered.size >= OWNER_CACHE_MAX) remembered.clear();
      remembered.set(threadId, hits.length === 1 ? hits[0]! : hits);
    },
  };
}
