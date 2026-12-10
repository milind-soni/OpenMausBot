import type { Action } from "./store";

/** Where a bot's conversation already sits when "Open beside" asks for it. */
export type OpenBeside = "beside" | "in-chat" | "already-beside";

export interface OpenBesideState {
  activeView: string;
  selectedId: string;
  newChat?: { botId: string } | null;
  bots: ReadonlyArray<{ id: string; threadId: string; switchingTo?: string }>;
  forkPanel: { kind: "bot" | "group"; ownerId: string; threadId: string } | null;
}

/** Whether a bot's conversation is the one the chat shows, the one the side panel holds, or neither. Only the last
 * opens beside the chat: the other two would show one conversation twice. */
export function openBesideOutcome(state: OpenBesideState, botId: string, threadId: string): OpenBeside {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  if (state.activeView === "chat" && state.selectedId === botId && state.newChat?.botId !== botId && (bot?.switchingTo ?? bot?.threadId) === threadId) return "in-chat";
  const panel = state.forkPanel;
  return panel?.kind === "bot" && panel.ownerId === botId && panel.threadId === threadId ? "already-beside" : "beside";
}

/** One of a bot's existing conversations, opened in the side panel beside the chat. */
export function openBesideAction(botId: string, threadId: string): Extract<Action, { type: "openForkPanel" }> {
  return { type: "openForkPanel", kind: "bot", ownerId: botId, threadId, focusComposer: true, beside: true };
}

/** Puts the cursor in the composer of the conversation beside the chat, or of the chat itself. */
export function focusChatComposer(beside = false): void {
  if (typeof document === "undefined") return;
  const boxes = [...document.querySelectorAll<HTMLElement>('[data-tour="composer"] textarea:not([disabled])')];
  boxes.find((box) => Boolean(box.closest("aside[data-thread-panel]")) === beside)?.focus();
}
