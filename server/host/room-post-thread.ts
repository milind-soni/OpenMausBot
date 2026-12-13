// The room thread a post_to_room message lands in: a fresh one of its own, so the post shows as a new line in the room feed.
import type { Store } from "../store.ts";

/**
 * Each post starts its own thread without becoming the room's current one, unless the person archived the current one:
 * archiving hides a thread but leaves it current, so the post's thread takes its place.
 * A confined poster keeps posting into the current thread: a fresh thread would carry none of its confinement.
 * Returns the post's new thread, or undefined when the post goes into the current one.
 */
export function roomPostThread(
  store: Pick<Store, "activeGroupTask" | "createGroupTask">,
  room: { id: string },
  confined: boolean,
): string | undefined {
  if (confined) return undefined;
  return store.createGroupTask(room.id, undefined, Boolean(store.activeGroupTask(room.id)?.archivedAt))?.threadId;
}
