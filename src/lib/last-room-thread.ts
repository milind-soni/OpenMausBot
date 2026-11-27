import type { Action, AppState, Group } from "@/state/store";
import { openFeedThread, roomFeedShows } from "./room-feed";

type Viewer = string | null | undefined;
const key = (viewer: string | null, roomId: string) => `omb.lastRoomThread:${JSON.stringify([viewer, roomId])}`;

export function rememberRoomThread(viewer: Viewer, roomId: string, threadId: string | null): void {
  if (viewer === undefined) return;
  try {
    if (threadId === null) localStorage.removeItem(key(viewer, roomId));
    else localStorage.setItem(key(viewer, roomId), threadId);
  } catch {}
}

function lastRoomThread(viewer: Viewer, roomId: string): string | null {
  if (viewer === undefined) return null;
  try { return localStorage.getItem(key(viewer, roomId)); } catch { return null; }
}

export function roomEntryThread(group: Pick<Group, "id" | "threadId" | "tasks">, viewer: Viewer, excluding?: string | null): string | undefined {
  const available = group.tasks?.filter((task) => task.archivedAt === undefined && task.threadId !== excluding);
  const last = lastRoomThread(viewer, group.id);
  return available?.find((task) => task.threadId === last)?.threadId
    ?? available?.find((task) => task.threadId === group.threadId)?.threadId
    ?? available?.[0]?.threadId ?? (available === undefined && group.threadId !== excluding ? group.threadId : undefined);
}

export function openRoomRow(dispatch: (action: Action) => void, group: Group,
  state: Pick<AppState, "config" | "activeView" | "selectedId" | "forkPanel">, viewer: Viewer): void {
  const feed = roomFeedShows(state.config, group);
  const panel = state.forkPanel;
  const available = (id: string) => group.tasks?.some((task) => task.threadId === id && task.archivedAt === undefined);
  if (feed && state.activeView === "chat" && state.selectedId === group.id && panel?.kind === "group" && panel.ownerId === group.id && available(panel.threadId)) return;
  dispatch({ type: "select", id: group.id });
  const target = feed && viewer !== undefined && roomEntryThread(group, viewer);
  if (target) dispatch(openFeedThread(group.id, target));
}
