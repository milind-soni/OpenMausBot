import { MAIN_THREAD_TITLE } from "../shared/wire.ts";
import { UNTITLED_THREAD } from "./task-record.ts";
import { UNTITLED_TASK } from "./thread-title.ts";

interface MainThreadCandidate {
  threadId: string;
  createdAt: number;
  archivedAt?: number;
  routineRunId?: string;
  askedAt?: number;
  /** Set when a bot opened the thread: a hand-off, a burst lane, its own side job. */
  openedBy?: object;
}

export function oldestThread(tasks: readonly MainThreadCandidate[]): string | undefined {
  const visible = tasks.filter((task) => !task.routineRunId);
  const open = visible.filter((task) => task.archivedAt === undefined);
  return (open.length ? open : visible).reduce<MainThreadCandidate | undefined>(
    (oldest, task) => (!oldest || task.createdAt < oldest.createdAt ? task : oldest), undefined,
  )?.threadId;
}

export function wasOldestThread(tasks: readonly MainThreadCandidate[], threadId: string): boolean {
  const saved = tasks.find((task) => task.threadId === threadId && !task.routineRunId);
  return saved !== undefined && !tasks.some((task) => !task.routineRunId && task.archivedAt === undefined && task.createdAt < saved.createdAt);
}

const open = (task: MainThreadCandidate) => !task.routineRunId && task.archivedAt === undefined;

/** A saved main stays put while open. Without a saved id, callers that need a stable default
 * prefer the oldest open conversation a person started. */
export function mainThread(tasks: readonly MainThreadCandidate[], chosenId?: string): string | undefined {
  if (chosenId) {
    if (tasks.some((task) => task.threadId === chosenId && open(task))) return chosenId;
    return mainThreadToKeep(tasks) ?? oldestThread(tasks);
  }
  return oldestThread(tasks.filter((task) => !task.openedBy && open(task))) ?? oldestThread(tasks);
}

/** What saving `choice` as a bot's main thread writes: null clears it; a thread id must be one of `tasks` that can be
 * main (not an automation run, not archived), else null comes back and nothing is saved. */
export function mainThreadChoicePatch(tasks: readonly MainThreadCandidate[], choice: string | null): { mainThreadChoice: string | undefined; mainThreadKept: undefined } | null {
  if (choice === null) return { mainThreadChoice: undefined, mainThreadKept: undefined };
  const chosen = tasks.find((task) => task.threadId === choice);
  return chosen && open(chosen) ? { mainThreadChoice: chosen.threadId, mainThreadKept: undefined } : null;
}

/** Clearing, archiving or deleting the main thread uses the same replacement.
 * Keeping that replacement means reopening the old main does not take it back. */
export function mainThreadToKeep(tasks: readonly MainThreadCandidate[], chosenId?: string, selectedId?: string): string | undefined {
  const live = tasks.filter(open);
  if (chosenId && live.some((task) => task.threadId === chosenId)) return undefined;
  const asked = live.reduce<MainThreadCandidate | undefined>(
    (latest, task) => ((task.askedAt ?? -1) > (latest?.askedAt ?? -1) ? task : latest), undefined,
  );
  return asked?.threadId ?? live.find((task) => task.threadId === selectedId)?.threadId ?? oldestThread(live);
}

/** The conversation whose saves stay in the bot's own memory: the one the person set as main while it is open, else the
 * oldest, archived or not. Unlike mainThread it does not follow where the person last wrote, so a conversation's notes
 * keep their scope. */
export function memoryHomeThread(tasks: readonly MainThreadCandidate[], chosenId?: string): string | undefined {
  const conversations = tasks.filter((task) => !task.routineRunId);
  if (chosenId && conversations.some((task) => task.threadId === chosenId && task.archivedAt === undefined)) return chosenId;
  return conversations.reduce<MainThreadCandidate | undefined>((oldest, task) => (!oldest || task.createdAt < oldest.createdAt ? task : oldest), undefined)?.threadId;
}

interface TitledThread {
  threadId: string;
  title: string;
  titleMode?: "automatic" | "manual";
  titleFromFirstMessage?: true;
}

/** Clients see the main thread as MAIN_THREAD_TITLE until a person names it, never its first message or a generated title.
 * A title from before titleMode existed counts as a person's unless it is the factory one or came from the first message. */
export function withMainThreadTitle<T extends TitledThread>(tasks: T[], mainThreadId: string | undefined): T[] {
  const automatic = (task: T) => task.titleMode === "automatic" || (task.titleMode === undefined && (task.titleFromFirstMessage === true || task.title === UNTITLED_THREAD || task.title === UNTITLED_TASK));
  return tasks.map((task) => (task.threadId === mainThreadId && automatic(task) ? { ...task, title: MAIN_THREAD_TITLE } : task));
}

/** A bot's main thread stays outside folders: strip any legacy projectId before sending tasks to clients. */
export function withoutMainThreadFolder<T extends { threadId: string; projectId?: string }>(tasks: T[], mainThreadId: string | undefined): T[] {
  return tasks.map((task) => {
    if (task.threadId !== mainThreadId || task.projectId === undefined) return task;
    const { projectId: _projectId, ...rest } = task;
    return rest as T;
  });
}
