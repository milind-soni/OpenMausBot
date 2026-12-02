import type { Dispatch } from "react";
import { api, type Action, type RoomThreadOwner } from "@/state/store";

/** Assigns or clears the human owner of a room thread; the room frame updates everyone live. */
export async function setRoomThreadOwner(
  groupId: string,
  threadId: string,
  owner: RoomThreadOwner | null,
  dispatch: Dispatch<Action>,
): Promise<boolean> {
  try {
    await api(`/api/groups/${encodeURIComponent(groupId)}/tasks/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify({ owner }),
    });
    return true;
  } catch (error) {
    dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
