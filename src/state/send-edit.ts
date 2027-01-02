import { api } from "./api";
import { sendArrived, sendReconciled } from "./optimistic-send";
import type { Action, AppState, Message } from "./store";

export async function sendEdit(action: Extract<Action, { type: "editMessage" }>, threadId: string | undefined, sendId: string, current: () => AppState) {
  const path = `/api/bots/${action.botId}/messages/${action.messageId}/edit`;
  const body = JSON.stringify({ text: action.text.trim(), threadId, sendId, ...(action.redoTurnId ? { redoTurnId: action.redoTurnId } : {}), ...(action.advancedRetry ? { advancedRetry: true } : {}) });
  if (action.redoTurnId) return api<{ message?: Message }>(path, { method: "POST", body });
  const result = await sendReconciled(
    () => api<{ message?: Message }>(path, { method: "POST", body, timeoutMs: 30_000 }),
    () => sendArrived(current().bots.find((bot) => bot.id === action.botId && bot.threadId === threadId)?.messages, sendId),
  );
  return "body" in result ? result.body : undefined;
}
