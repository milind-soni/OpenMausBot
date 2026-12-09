import type { Coordinator } from "../coordinator.ts";
import type { StoreChange } from "../store.ts";

/** Why a question parked in a thread ended: the thread was archived or closed, so nobody answers it there now. */
export const WAIT_THREAD_ENDED_REASON = "The thread it waited in was archived or closed";

type Threads = {
  botByThread(threadId: string): { id: string } | null;
  taskByThread(botId: string, threadId: string): { archivedAt?: number } | null | undefined;
  groupByThread(threadId: string): { id: string } | undefined;
  groupTaskByThread(groupId: string, threadId: string): { archivedAt?: number } | undefined;
};

/** A bot's thread or a room's thread that is archived. */
export function archivedThread(store: Threads, threadId: string): boolean {
  const bot = store.botByThread(threadId);
  if (bot) return store.taskByThread(bot.id, threadId)?.archivedAt !== undefined;
  const room = store.groupByThread(threadId);
  return room ? store.groupTaskByThread(room.id, threadId)?.archivedAt !== undefined : false;
}

/** A thread just archived (or every archived one, at start) lets go of the questions parked in it. */
export function releaseArchivedWaits(store: Threads, coordinator: Pick<Coordinator, "active" | "releaseParkedIn">, threadId?: string): void {
  const threads = threadId === undefined ? new Set(coordinator.active().filter((node) => node.status === "waiting").map((node) => node.threadId)) : [threadId];
  for (const id of threads) if (archivedThread(store, id)) coordinator.releaseParkedIn(id, WAIT_THREAD_ENDED_REASON);
}

/** Every archive write (a bot's thread, or a room's) lets go of the questions parked in that thread. */
export function watchArchivedWaits(store: Threads & { onChange(listener: (change: StoreChange) => void): () => void }, coordinator: Pick<Coordinator, "active" | "releaseParkedIn">): () => void {
  return store.onChange((change) => {
    if (change.type === "group") releaseArchivedWaits(store, coordinator);
    else if (change.type === "bot" && change.threadId) releaseArchivedWaits(store, coordinator, change.threadId);
  });
}

/** At boot, once the coordinator may open (after the engines are read): end what archived threads hold, then keep
 * watching. Watching earlier would open the coordinator from a store change before its restart reconcile may run. */
export function startArchivedWaits(store: Parameters<typeof watchArchivedWaits>[0], coordinator: Pick<Coordinator, "active" | "releaseParkedIn">): () => void {
  releaseArchivedWaits(store, coordinator);
  return watchArchivedWaits(store, coordinator);
}
