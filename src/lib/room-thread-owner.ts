import { useEffect, useState, type Dispatch } from "react";
import { api, type Action, type RoomThreadOwner } from "@/state/store";

/** The addresses of the people who can see a room thread, the only ones who may own it: read while `open`, null until
 * then and when it could not be read. */
export function useThreadOwnerChoices(groupId: string, threadId: string, open: boolean): ReadonlySet<string> | null {
  const [choices, setChoices] = useState<{ key: string; emails: ReadonlySet<string> } | null>(null);
  const key = `${groupId}/${threadId}`;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api<{ people: Array<{ email: string }> }>(`/api/groups/${encodeURIComponent(groupId)}/tasks/${encodeURIComponent(threadId)}/owners`)
      .then((answer) => { if (alive) setChoices({ key, emails: new Set(answer.people.map((person) => person.email.toLowerCase())) }); })
      .catch(() => { if (alive) setChoices(null); });
    return () => { alive = false; };
  }, [open, groupId, threadId, key]);
  return choices?.key === key ? choices.emails : null;
}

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
