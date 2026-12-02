import type { Coordinator } from "../coordinator.ts";

/** Why a question parked in a thread ended: the thread was archived or closed, so nobody answers it there now. */
export const WAIT_THREAD_ENDED_REASON = "The thread it waited in was archived or closed";

type Threads = {
  botByThread(threadId: string): { id: string } | null;
  taskByThread(botId: string, threadId: string): { archivedAt?: number } | null | undefined;
};

export function archivedThread(store: Threads, threadId: string): boolean {
  const bot = store.botByThread(threadId);
  return Boolean(bot) && store.taskByThread(bot!.id, threadId)?.archivedAt !== undefined;
}

/** A thread just archived (or every archived one, at start) lets go of the questions parked in it. */
export function releaseArchivedWaits(store: Threads, coordinator: Pick<Coordinator, "active" | "releaseParkedIn">, threadId?: string): void {
  const threads = threadId === undefined ? new Set(coordinator.active().filter((node) => node.status === "waiting").map((node) => node.threadId)) : [threadId];
  for (const id of threads) if (archivedThread(store, id)) coordinator.releaseParkedIn(id, WAIT_THREAD_ENDED_REASON);
}
