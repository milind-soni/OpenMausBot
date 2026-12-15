import { useCallback, useMemo } from "react";

import type { Message } from "@/state/store";
import type { useStoreDispatch } from "@/state/store-select";
import { redoTurn } from "./automation-note";

export type RedoStep = { turnId: string; run: () => void };

/** Running the person's latest request again: Regenerate with its same words, and Redo this step on the latest step while
 * its request is the latest, which puts that step's files back first (server/routes/put-back-files.ts redoStep). */
export function useRunAgain(messages: readonly Message[], lastUserMessage: Pick<Message, "id" | "text"> | undefined,
  bot: { id: string; threadId: string; busy?: boolean }, dispatch: ReturnType<typeof useStoreDispatch>): { regenerate: () => void; redo?: RedoStep } {
  const { id: botId, threadId, busy } = bot;
  const again = useCallback((redoTurnId?: string) => {
    if (!lastUserMessage?.text || busy || lastUserMessage.id.startsWith("optimistic-")) return;
    dispatch({ type: "editMessage", botId, threadId, messageId: lastUserMessage.id, text: lastUserMessage.text, ...(redoTurnId ? { redoTurnId } : {}) });
  }, [lastUserMessage, busy, botId, threadId, dispatch]);
  const turnId = useMemo(() => redoTurn(messages), [messages]);
  return useMemo(() => ({ regenerate: () => again(), redo: turnId ? { turnId, run: () => again(turnId) } : undefined }), [again, turnId]);
}
