import { roomFeedShows } from "@/lib/room-feed";
import { newChatThreadId } from "@/state/new-chat";
import type { AppState } from "@/state/store";

/** One place the person had open: a bot's or a room's conversation (a bot's blank new chat: its new-chat thread id and
 * project), or one of the app's pages. */
export type ViewPlace =
  | { view: "chat"; id: string; threadId?: string; projectId?: string }
  | { view: "web-panel"; id: string | null }
  | { view: Exclude<AppState["activeView"], "chat" | "web-panel"> };

export interface ViewHistory {
  entries: readonly ViewPlace[];
  index: number;
}

export const EMPTY_VIEW_HISTORY: ViewHistory = { entries: [], index: -1 };

/** How many places Back can reach; the oldest go first. */
export const VIEW_HISTORY_LIMIT = 50;

export type PlaceState = Pick<AppState, "activeView" | "selectedId" | "bots" | "groups" | "webPanelId" | "newChat" | "forkPanel" | "config">;

/** The thread a room shows: with its feed, the one open beside or over the feed (none while only the feed shows);
 * otherwise the room's current thread. */
export function roomThreadShown(state: Pick<PlaceState, "forkPanel" | "config">, room: AppState["groups"][number]): string | undefined {
  if (!roomFeedShows(state.config, room)) return room.threadId;
  const panel = state.forkPanel;
  return panel?.kind === "group" && panel.ownerId === room.id ? panel.threadId : undefined;
}

/** The place on screen now, or null while nothing is open yet. */
export function currentPlace(state: PlaceState): ViewPlace | null {
  if (state.activeView === "web-panel") return { view: "web-panel", id: state.webPanelId ?? null };
  if (state.activeView !== "chat") return { view: state.activeView };
  if (!state.selectedId) return null;
  const room = state.groups.find((group) => group.id === state.selectedId);
  if (room) return { view: "chat", id: room.id, threadId: roomThreadShown(state, room) };
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (!bot) return null;
  const blank = state.newChat?.botId === bot.id ? state.newChat : null;
  if (blank) return { view: "chat", id: bot.id, threadId: newChatThreadId(bot.id), ...(blank.projectId ? { projectId: blank.projectId } : {}) };
  return { view: "chat", id: bot.id, threadId: bot.switchingTo ?? bot.threadId };
}

/** False while the bot on screen is still opening another conversation (the server has not answered yet). */
export function placeSettled(state: Pick<AppState, "activeView" | "selectedId" | "bots">): boolean {
  if (state.activeView !== "chat") return true;
  return !state.bots.find((bot) => bot.id === state.selectedId)?.switchingTo;
}

export function placeKey(place: ViewPlace | null): string {
  if (!place) return "";
  if (place.view === "chat") return `chat:${place.id}:${place.threadId ?? ""}${place.projectId ? `:${place.projectId}` : ""}`;
  if (place.view === "web-panel") return `web-panel:${place.id ?? ""}`;
  return place.view;
}

/** The history without the place at `index`, which failed to open: Back and Forward go past it from then on. */
export function dropPlace(history: ViewHistory, index: number, current: number): ViewHistory {
  const entries = history.entries.filter((_, at) => at !== index);
  return { entries, index: current > index ? current - 1 : current };
}

/** The history with `place` opened from where the person is in it: places they had gone back from are dropped. */
export function recordPlace(history: ViewHistory, place: ViewPlace): ViewHistory {
  const current = history.entries[history.index];
  if (current && placeKey(current) === placeKey(place)) return history;
  const entries = [...history.entries.slice(0, history.index + 1), place].slice(-VIEW_HISTORY_LIMIT);
  return { entries, index: entries.length - 1 };
}

/** The index one step back (-1) or forward (1) that can still be opened, skipping places that are gone; null if none. */
export function stepIndex(history: ViewHistory, step: 1 | -1, opens: (place: ViewPlace) => boolean): number | null {
  for (let index = history.index + step; index >= 0 && index < history.entries.length; index += step) {
    if (opens(history.entries[index]!)) return index;
  }
  return null;
}

/** Whether a place can still be opened: its bot or room is still there. Pages always can. */
export function placeOpens(state: Pick<AppState, "bots" | "groups">, place: ViewPlace): boolean {
  if (place.view === "web-panel") return Boolean(place.id);
  if (place.view !== "chat") return true;
  return state.groups.some((group) => group.id === place.id) || state.bots.some((bot) => bot.id === place.id);
}
