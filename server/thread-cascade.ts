// Safe cascade-delete planning and deterministic run creation keys (docs/design/threads-in-sqlite.md, section 13).
import { createHash } from "node:crypto";

export interface CascadeOwner {
  id: string;
  tasks?: ReadonlyArray<{
    threadId: string;
    openedBy?: { threadId?: string };
    forkedFrom?: { threadId?: string };
    creationKey?: string;
  }>;
}

export interface CascadeDeleteGroup {
  botId: string;
  threadIds: string[];
}

/**
 * Transitively collects all threads that must cascade-delete with `rootThreadIds`:
 * - conversations opened by any deleted thread (`openedBy.threadId`), across bots;
 * - side conversations returned by `sideThreadsFor`.
 * Forks (`forkedFrom` without a matching `openedBy.threadId`) are their own conversations and are never included.
 */
export function collectCascadeDeleteThreads(
  bots: readonly CascadeOwner[],
  rootBotId: string,
  rootThreadIds: readonly string[],
  sideThreadsFor?: (threadId: string) => readonly string[],
): CascadeDeleteGroup[] {
  const visited = new Set<string>();
  const ownerByThread = new Map<string, string>();
  const childrenByParent = new Map<string, string[]>();

  for (const bot of bots) {
    for (const task of bot.tasks ?? []) {
      ownerByThread.set(task.threadId, bot.id);
      const parentId = task.openedBy?.threadId;
      if (parentId) {
        let list = childrenByParent.get(parentId);
        if (!list) childrenByParent.set(parentId, list = []);
        list.push(task.threadId);
      }
    }
  }

  const queue: string[] = [];
  for (const tid of rootThreadIds) {
    if (!visited.has(tid)) {
      visited.add(tid);
      if (!ownerByThread.has(tid)) ownerByThread.set(tid, rootBotId);
      queue.push(tid);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
    for (const side of sideThreadsFor?.(current) ?? []) {
      if (!visited.has(side)) {
        visited.add(side);
        queue.push(side);
      }
    }
  }

  const grouped = new Map<string, string[]>();
  for (const tid of visited) {
    const botId = ownerByThread.get(tid);
    if (!botId) continue;
    let list = grouped.get(botId);
    if (!list) grouped.set(botId, list = []);
    list.push(tid);
  }
  return [...grouped.entries()].map(([botId, threadIds]) => ({ botId, threadIds }));
}

export type RunCreationKeyInput =
  | { kind: "schedule"; routineId: string; scheduledFor: number; botId?: string }
  | { kind: "webhook"; webhookId: string; deliveryId?: string; body?: unknown };

/** Deterministic creation key for an automation run's conversation so retries look up and reuse the same thread. */
export function runCreationKey(input: RunCreationKeyInput): string {
  if (input.kind === "schedule") {
    const base = `routine:${input.routineId}:${input.scheduledFor}`;
    return input.botId ? `${base}:${input.botId}` : base;
  }
  const delivery = input.deliveryId?.trim()
    ? input.deliveryId.trim()
    : createHash("sha256").update(typeof input.body === "string" ? input.body : JSON.stringify(input.body ?? null)).digest("hex").slice(0, 32);
  return `webhook:${input.webhookId}:${delivery}`;
}

/** Finds an existing thread on `owner` with a matching `creationKey` (for idempotent retry lookups). */
export function findTaskByCreationKey<T extends { creationKey?: string }>(
  tasks: readonly T[] | undefined,
  creationKey: string,
): T | undefined {
  return tasks?.find((task) => task.creationKey === creationKey);
}
