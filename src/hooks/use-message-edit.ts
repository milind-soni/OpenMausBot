import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import { keepMessageEdit, keptMessageEdit } from "@/lib/kept-drafts";
import type { Action } from "@/state/store";

const keptId = (threadId: string) => keptMessageEdit(threadId)?.messageId ?? null;

/** Which of the person's sent messages is being edited in the conversation on screen. An edit left for another chat is
 * open again on coming back, and so is one that could not be sent. */
export function useMessageEdit(botId: string, threadId: string, dispatch: Dispatch<Action>) {
  const [editingId, setEditingId] = useState(() => keptId(threadId));
  const shown = useRef(threadId);
  useEffect(() => {
    shown.current = threadId;
    setEditingId(keptId(threadId));
    return () => { shown.current = ""; };
  }, [botId, threadId]);
  const close = useCallback(() => {
    keepMessageEdit(threadId, undefined);
    setEditingId(null);
  }, [threadId]);
  const startEdit = useCallback((id: string) => {
    if (keptId(threadId) !== id) keepMessageEdit(threadId, undefined);
    setEditingId(id);
  }, [threadId]);
  const submitEdit = useCallback((messageId: string, text: string) => {
    close(); // the editor goes first: a double Enter can't fork twice
    dispatch({ type: "editMessage", botId, threadId, messageId, text, onFailed: () => {
      if (keptId(threadId)) return;
      keepMessageEdit(threadId, { messageId, text });
      if (shown.current === threadId) setEditingId((now) => now ?? messageId);
    } });
  }, [botId, threadId, dispatch, close]);
  return { editingId, startEdit, cancelEdit: close, submitEdit };
}
