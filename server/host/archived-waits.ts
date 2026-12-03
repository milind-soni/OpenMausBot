import type { Coordinator } from "../coordinator.ts";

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
