// The room thread a post_to_room message lands in: a fresh one of its own, so the post shows as a new line in the room feed.
import type { Store } from "../store.ts";

/**
 * Each post starts its own thread, titled from the post, as a line the person writes in the feed would. Like that line
 * it does not become the room's current thread, unless the person archived the current one: archiving hides a thread
 * but leaves it current, so the post's thread takes its place.
 * A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement.
 */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask" | "titleGroupTaskFromFirstMessage">,
  room: { id: string; threadId: string },
  message: string,
  confined: boolean,
): string {
  if (confined) return room.threadId;
  const task = store.createGroupTask(room.id, undefined, Boolean(store.activeGroupTask(room.id)?.archivedAt));
  if (!task) return room.threadId;
  store.titleGroupTaskFromFirstMessage(room.id, message, task.threadId);
  return task.threadId;
}
