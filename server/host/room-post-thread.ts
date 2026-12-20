import type { Store } from "../store.ts";

/** A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement. */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask">,
  room: { id: string },
  confined: boolean,
  openerId?: string,
): string | undefined {
  if (confined) return undefined;
  return store.createGroupTask(room.id, undefined, Boolean(store.activeGroupTask(room.id)?.archivedAt), undefined, openerId)?.threadId;
}

/** OMB_TEST_POST_TITLE_FAILS names a post whose title save a real-server test makes fail; production never sets it. */
export function titlePostThread(store: Pick<Store, "titleGroupTaskFromFirstMessage">, roomId: string, threadId: string, text: string): void {
  try {
    if (process.env.OMB_TEST_POST_TITLE_FAILS === text) throw new Error("OMB_TEST_POST_TITLE_FAILS");
    store.titleGroupTaskFromFirstMessage(roomId, text, threadId);
  } catch (error) {
    console.warn(`[rooms] a post's thread kept no title: ${error instanceof Error ? error.message : String(error)}`);
  }
}
