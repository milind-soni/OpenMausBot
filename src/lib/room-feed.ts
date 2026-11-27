import { roomFeedEnabled } from "@/lib/feature-flags";
import { SIDEBAR_INLINE } from "@/lib/use-media-query";
import { api, type Action, type AppState, type Group } from "@/state/store";

export type FeedRoom = Pick<Group, "dm"> & { messages?: readonly unknown[] };
type ThreadOwner = { id: string; threadId: string; dm?: boolean; tasks?: ReadonlyArray<{ threadId: string }> };

const wideWindow = () => typeof window === "undefined" || typeof window.matchMedia !== "function" || window.matchMedia(SIDEBAR_INLINE).matches;

export function roomFeedShows(config: AppState["config"] | undefined, group: FeedRoom | undefined, wide = wideWindow()): boolean {
  return Boolean(group) && roomFeedEnabled(config) && !group!.dm && wide;
}

export const openFeedThread = (groupId: string, threadId: string, focusComposer = false): Action =>
  ({ type: "openForkPanel", kind: "group", ownerId: groupId, threadId, ...(focusComposer ? { focusComposer } : {}) });

let draftWanted: string | null = null;
const draftListeners = new Set<() => void>();

export function onRoomDraft(groupId: string, open: () => void): () => void {
  const take = () => {
    if (draftWanted !== groupId) return;
    draftWanted = null;
    open();
  };
  draftListeners.add(take);
  take();
  return () => { draftListeners.delete(take); };
}

export function feedThreadAction(action: Action, state: Pick<AppState, "config" | "groups" | "selectedId" | "activeView">): Action | null {
  if (action.type === "select" || action.type === "openForkPanel") draftWanted = null;
  if (action.type !== "switchGroupTask" && action.type !== "newGroupTask") return action;
  if (!roomFeedShows(state.config, state.groups.find((group) => group.id === action.groupId))) return action;
  if (action.type === "switchGroupTask") return openFeedThread(action.groupId, action.threadId);
  draftWanted = action.groupId;
  for (const take of draftListeners) take();
  return state.selectedId === action.groupId && state.activeView === "chat" ? null : { type: "select", id: action.groupId };
}

export function openRoomThreadThen(dispatch: (action: Action) => void, state: Pick<AppState, "config" | "groups">, groupId: string, threadId: string,
  showRoom: (groupId: string) => void): void {
  if (!roomFeedShows(state.config, state.groups.find((group) => group.id === groupId))) {
    dispatch({ type: "switchGroupTask", groupId, threadId });
    showRoom(groupId);
    return;
  }
  showRoom(groupId);
  dispatch(openFeedThread(groupId, threadId));
}

export function openThreadBeside(dispatch: (action: Action) => void, threadId: string,
  state: Pick<AppState, "config" | "activeView" | "selectedId"> & { groups: readonly (ThreadOwner & FeedRoom)[] }): boolean {
  const group = state.groups.find((owner) => (owner.tasks ?? []).some((task) => task.threadId === threadId));
  if (!group || !roomFeedShows(state.config, group)) return false;
  if (state.activeView !== "chat" || state.selectedId !== group.id) dispatch({ type: "select", id: group.id });
  dispatch(openFeedThread(group.id, threadId));
  return true;
}

/** A feed room's line in the sidebar: the title of its thread that moved last, since its current thread need not be. */
export function feedPreview(group: Pick<Group, "tasks">): string | undefined {
  const said = (group.tasks ?? []).filter((task) => task.archivedAt === undefined && task.lastThreadOrderAt !== undefined);
  return said.sort((a, b) => (b.lastThreadOrderAt ?? 0) - (a.lastThreadOrderAt ?? 0))[0]?.title;
}

/** A room's threads still marked unread from before this place had the feed for everyone (`features.roomFeedSince`).
 * The single transcript only ever read the thread on screen, so such marks were never going to clear on their own; the
 * feed reads them once. A mark made since stays until its thread is opened. */
export function staleUnreadThreads(group: Pick<Group, "tasks">, since: number | undefined): string[] {
  if (typeof since !== "number" || !Number.isFinite(since)) return [];
  return (group.tasks ?? []).filter((task) => task.unread === true && (task.updatedAt ?? task.lastThreadOrderAt ?? task.createdAt) < since)
    .map((task) => task.threadId);
}

const CAUGHT_UP_KEY = "omb-room-feed-old-marks-read";
/** As many threads as the room's read route takes in one request. */
const READ_BATCH = 500;
const reading = new Set<string>();
type Store = Pick<Storage, "getItem" | "setItem">;

function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function caughtUp(storage: Store | null): Set<string> {
  try { return new Set<string>(JSON.parse(storage?.getItem(CAUGHT_UP_KEY) ?? "[]") as string[]); } catch { return new Set(); }
}

/** Reads a room's old marks (staleUnreadThreads) the first time it shows as its feed on this device: all of them in one
 * request to the room's read route, so one answer and one frame. The room counts as done only once that read
 * succeeded; a failure leaves it to try again the next time the room shows. A thread marked unread on purpose later
 * keeps its mark. Resolves to whether the room is done. */
export async function catchUpOldMarks(group: Pick<Group, "id" | "tasks">, since: number | undefined,
  onGroup: (group: Partial<Group> & { id: string }) => void,
  { request = api, storage = safeStorage() }: { request?: typeof api; storage?: Store | null } = {}): Promise<boolean> {
  if (typeof since !== "number" || reading.has(group.id) || caughtUp(storage).has(group.id)) return false;
  reading.add(group.id);
  try {
    const stale = staleUnreadThreads(group, since);
    for (let at = 0; at < stale.length; at += READ_BATCH) {
      const result = await request<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${group.id}/read`,
        { method: "POST", body: JSON.stringify({ threadIds: stale.slice(at, at + READ_BATCH) }) });
      if (result?.group) onGroup(result.group);
    }
    const done = caughtUp(storage);
    done.add(group.id);
    try { storage?.setItem(CAUGHT_UP_KEY, JSON.stringify([...done])); } catch { /* read again next time: harmless */ }
    return true;
  } catch {
    return false;
  } finally {
    reading.delete(group.id);
  }
}
