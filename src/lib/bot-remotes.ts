// A bot's remotes: the pages it made that work an app on the person's own computer, shown in the side panel's Remote tab.
import { useMemo, useSyncExternalStore } from "react";
import type { BotLibraryApp } from "../../shared/bot-library";
import { useBotLibrary } from "@/components/bot-panel/use-bot-library";
import type { Bot } from "@/state/store";
import { askComputerPanelView, rememberComputerPanelOpen } from "./computer-panel-focus";
import { writeComputerPanelView } from "./computer-panel-view";

export type BotRemote = Pick<BotLibraryApp, "threadId" | "messageId" | "at" | "title">;

/** Newest first: the open conversation as it is now, over what the server lists for the rest. */
export function mergeRemotes(bot: Pick<Bot, "threadId" | "messages">, listed: readonly BotLibraryApp[]): BotRemote[] {
  const open = bot.messages.flatMap((message) => message.app
    ? [{ remote: message.app.remote === true && Boolean(message.app.doc), threadId: bot.threadId, messageId: message.id, at: message.at, title: message.app.title }] : []);
  const known = new Set(open.map((one) => one.messageId));
  return [...open, ...listed.filter((one) => !known.has(one.messageId))].filter((one) => one.remote)
    .map(({ threadId, messageId, at, title }) => ({ threadId, messageId, at, title })).sort((left, right) => right.at - left.at);
}

/** Null until the server has answered or failed to, unless the open conversation already holds one. */
export function useBotRemotes(bot: Pick<Bot, "id" | "threadId" | "tasks" | "messages">): BotRemote[] | null {
  const library = useBotLibrary(bot);
  return useMemo(() => {
    const remotes = mergeRemotes(bot, library?.apps ?? []);
    return library === null && !remotes.length ? null : remotes;
  }, [bot.threadId, bot.messages, library]);
}

const key = (botId: string) => `omb-remote:${botId}`;
const listeners = new Set<() => void>();

function readChoice(botId: string): string | null {
  try { return localStorage.getItem(key(botId)); } catch { return null; }
}

export function chooseRemote(botId: string, messageId: string): void {
  try { localStorage.setItem(key(botId), messageId); } catch { /* The newest one shows instead. */ }
  for (const listener of listeners) listener();
}

export function useChosenRemote(botId: string): string | null {
  return useSyncExternalStore((changed) => { listeners.add(changed); return () => { listeners.delete(changed); }; }, () => readChoice(botId));
}

export function openRemote(dispatch: (action: { type: "toggleComputer"; open: true; botId: string }) => void, remote: { botId: string; messageId: string }, opener: HTMLElement, keyboard: boolean): void {
  chooseRemote(remote.botId, remote.messageId);
  writeComputerPanelView(remote.botId, "remote");
  rememberComputerPanelOpen({ botId: remote.botId, opener, tabs: keyboard });
  askComputerPanelView(remote.botId, "remote");
  dispatch({ type: "toggleComputer", open: true, botId: remote.botId });
}
