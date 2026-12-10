// The room thread a post_to_room message lands in: the room's current thread, unless the person archived it.
import type { Store } from "../store.ts";

/**
 * Archiving a thread hides it but leaves it current, so a post there would be hidden too.
 * An archived current thread gets a fresh current thread, titled from the post, as the person's "New thread" would.
 * A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement.
 */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask" | "titleGroupTaskFromFirstMessage">,
  room: { id: string; threadId: string },
  message: string,
  confined: boolean,
): string {
  if (confined || !store.activeGroupTask(room.id)?.archivedAt) return room.threadId;
  const task = store.createGroupTask(room.id);
  if (!task) return room.threadId;
  store.titleGroupTaskFromFirstMessage(room.id, message, task.threadId);
  return task.threadId;
}
