import type { Store } from "../store.ts";

/** A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement. */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask">,
  room: { id: string },
  confined: boolean,
): string | undefined {
  if (confined) return undefined;
  return store.createGroupTask(room.id, undefined, Boolean(store.activeGroupTask(room.id)?.archivedAt))?.threadId;
}

export function titlePostThread(store: Pick<Store, "titleGroupTaskFromFirstMessage">, roomId: string, threadId: string, text: string): void {
  try {
    store.titleGroupTaskFromFirstMessage(roomId, text, threadId);
  } catch (error) {
    console.warn(`[rooms] a post's thread kept no title: ${error instanceof Error ? error.message : String(error)}`);
  }
}
