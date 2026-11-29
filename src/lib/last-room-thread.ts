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
  state: Pick<AppState, "config" | "activeView" | "selectedId" | "forkPanel" | "roomTopics">, viewer: Viewer): void {
  if (!roomFeedShows(state.config, group)) { dispatch({ type: "select", id: group.id }); return; }
  const here = state.activeView === "chat" && state.selectedId === group.id;
  if (here && state.roomTopics?.groupId === group.id && state.roomTopics.focus === "list") return;
  const panel = state.forkPanel;
  const keep = here && panel?.kind === "group" && panel.ownerId === group.id && group.tasks?.some((task) => task.threadId === panel.threadId && task.archivedAt === undefined);
  if (!keep) {
    dispatch({ type: "select", id: group.id });
    const target = viewer !== undefined && roomEntryThread(group, viewer);
    if (target) dispatch(openFeedThread(group.id, target));
  }
  dispatch({ type: "openRoomTopics", groupId: group.id, focus: "list" });
}
