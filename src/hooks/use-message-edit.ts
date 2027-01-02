import { useCallback, useEffect, useState, type Dispatch } from "react";
import { keepDraft, newestDraftId, sendDraft, type DraftSpot } from "@/lib/kept-drafts";
import type { Action } from "@/state/store";

const spotOf = (threadId: string, id: string): DraftSpot => ({ threadId, id, part: "message" });
const leftOpen = (threadId: string) => newestDraftId(threadId, "message");
const onScreen = new Set<{ threadId: string; reopen: (messageId: string) => void }>();

/** Which of the person's sent messages is being edited in the conversation on screen. An edit left for another chat is
 * open again on coming back, and so is one that could not be sent. */
export function useMessageEdit(botId: string, threadId: string, dispatch: Dispatch<Action>) {
  const [open, setOpen] = useState(() => ({ botId, threadId, id: leftOpen(threadId) }));
  // During render, not in an effect: a chat and its fork share message ids, so one render with the other chat's id would open the wrong editor.
  if (open.threadId !== threadId || open.botId !== botId) setOpen({ botId, threadId, id: leftOpen(threadId) });
  const editingId = open.threadId === threadId && open.botId === botId ? open.id : null;
  const edit = useCallback((id: string | null) => setOpen({ botId, threadId, id }), [botId, threadId]);
  useEffect(() => {
    const chat = { threadId, reopen: (id: string) => setOpen((now) => now.threadId === threadId && now.id === null ? { ...now, id } : now) };
    onScreen.add(chat);
    return () => { onScreen.delete(chat); };
  }, [threadId]);
  const startEdit = useCallback((messageId: string) => edit(messageId), [edit]);
  const cancelEdit = useCallback((messageId: string) => {
    keepDraft(spotOf(threadId, messageId), undefined);
    edit(null);
  }, [threadId, edit]);
  const submitEdit = useCallback((messageId: string, text: string) => {
    const refused = sendDraft(spotOf(threadId, messageId), text);
    edit(null); // the editor goes first: a double Enter can't fork twice
    dispatch({ type: "editMessage", botId, threadId, messageId, text, onFailed: () => {
      if (!refused()) return;
      for (const chat of onScreen) if (chat.threadId === threadId) chat.reopen(messageId);
    } });
  }, [botId, threadId, dispatch, edit]);
  return { editingId, startEdit, cancelEdit, submitEdit };
}
