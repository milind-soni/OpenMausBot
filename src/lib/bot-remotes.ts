// A bot's remotes: the easy versions of apps it made, each a page that works the real app on the person's own computer.
// They share the side panel's Screen tab with the screen itself.
import { useMemo, useSyncExternalStore } from "react";
import type { BotLibraryApp } from "../../shared/bot-library";
import { useBotLibrary } from "@/components/bot-panel/use-bot-library";
import type { Bot } from "@/state/store";
import { askComputerPanelView, rememberComputerPanelOpen } from "./computer-panel-focus";

export type BotRemote = Pick<BotLibraryApp, "threadId" | "messageId" | "at" | "title">;

/** Newest first: the open conversation as it is now, over what the server lists for the rest. */
export function mergeRemotes(bot: Pick<Bot, "threadId" | "messages">, listed: readonly BotLibraryApp[]): BotRemote[] {
  const open = bot.messages.flatMap((message) => message.app
    ? [{ remote: message.app.remote === true && Boolean(message.app.doc), threadId: bot.threadId, messageId: message.id, at: message.at, title: message.app.title }] : []);
  const known = new Set(open.map((one) => one.messageId));
  return [...open, ...listed.filter((one) => !known.has(one.messageId))].filter((one) => one.remote)
    .map(({ threadId, messageId, at, title }) => ({ threadId, messageId, at, title })).sort((left, right) => right.at - left.at);
}

/** Null until the server has answered or failed to. */
export function useBotRemotes(bot: Pick<Bot, "id" | "threadId" | "tasks" | "messages">): BotRemote[] | null {
  const library = useBotLibrary(bot);
  // A page opened from its card may be in a conversation the list was read before.
  const opened = useSyncExternalStore(subscribe, () => choices.get(bot.id), () => undefined);
  return useMemo(() => {
    if (library === null) return null;
    const remotes = mergeRemotes(bot, library?.apps ?? []);
    return !opened || remotes.some((one) => one.messageId === opened.messageId) || bot.messages.some((one) => one.id === opened.messageId) ? remotes : [...remotes, opened];
  }, [bot.threadId, bot.messages, library, opened]);
}

const key = (botId: string) => `omb-remote:${botId}`;
const listeners = new Set<() => void>();
const choices = new Map<string, BotRemote>();

function readChoice(botId: string): string | null {
  const chosen = choices.get(botId);
  if (chosen) return chosen.messageId;
  try { return localStorage.getItem(key(botId)); } catch { return null; }
}

export function chooseRemote(botId: string, remote: BotRemote): void {
  choices.set(botId, remote);
  try { localStorage.setItem(key(botId), remote.messageId); } catch { /* Kept until the window closes. */ }
  for (const listener of listeners) listener();
}

const subscribe = (changed: () => void) => { listeners.add(changed); return () => { listeners.delete(changed); }; };

export function useChosenRemote(botId: string): string | null {
  return useSyncExternalStore(subscribe, () => readChoice(botId), () => null);
}

export function openRemote(dispatch: (action: { type: "toggleComputer"; open: true; botId: string }) => void, botId: string, remote: BotRemote, opener: HTMLElement, keyboard: boolean): void {
  chooseRemote(botId, remote);
  rememberComputerPanelOpen({ botId, opener, tabs: keyboard });
  askComputerPanelView(botId, "remote");
  dispatch({ type: "toggleComputer", open: true, botId });
}
