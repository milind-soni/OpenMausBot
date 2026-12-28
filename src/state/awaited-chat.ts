// The open chat moved to another conversation because its own was deleted, and that one's messages have not come: its
// box is locked until they do. The window that deleted it gets them with the answer, and the server sends them along
// when the bot's own open conversation changed with it. Anyone else who had the deleted one open reads them here.
import { useEffect } from "react";
import { api, retryRequest } from "./api";
import { selectedOwner } from "./message-history";
import { SWITCH_MESSAGE_COUNT, type Action, type AppState, type Bot, type Message } from "./store";

type Page = { messages: Message[]; hasMore?: boolean; activeLeafId?: string | null };

/** How long the messages may take to come by themselves before they are read. */
const COMING_MS = 300;
/** A read that never ends counts as failed, so it is tried again. */
const READ_TIMEOUT_MS = 60_000;

/** The bot whose open chat waits for its messages: not one that a blank new chat covers, or that is moving on to a
 * conversation the person has just chosen, which brings its own. */
export function awaitedChat(state: Pick<AppState, "bots" | "groups" | "selectedId" | "newChat">): Bot | undefined {
  const owner = selectedOwner(state);
  return owner && "awaitingThreadSnapshot" in owner && owner.awaitingThreadSnapshot && !owner.switchingTo && state.newChat?.botId !== owner.id ? owner : undefined;
}

/** Reads the messages the open chat waits for, once for each time it waits and again only after a failed read. In the
 * background: a page out of sight, or a Cloud asleep, is not woken for it. */
export function useAwaitedChat(current: AppState, state: () => AppState, dispatch: (action: Action) => void): void {
  const waiting = awaitedChat(current), botId = waiting?.id, threadId = waiting?.threadId;
  useEffect(() => {
    if (!botId || !threadId) return;
    let over = false;
    const stillWaits = () => { const bot = over ? undefined : awaitedChat(state()); return bot?.id === botId && bot.threadId === threadId ? bot : undefined; };
    const timer = setTimeout(() => retryRequest(() => Boolean(stillWaits()), async () => {
      if (!stillWaits()) return;
      const page = await api<Page>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=${SWITCH_MESSAGE_COUNT}`, { background: true, timeoutMs: READ_TIMEOUT_MS });
      if (!Array.isArray(page.messages)) throw new Error("no messages in the answer");
      const bot = stillWaits();
      if (bot) dispatch({ type: "botPatched", bot: { ...bot, ...page } });
    }), COMING_MS);
    return () => { over = true; clearTimeout(timer); };
  }, [botId, threadId, state, dispatch]);
}
