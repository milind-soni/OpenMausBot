import type { Action, AppState } from "./store";

export type RoomTopics = { groupId: string; focus: "list" | "composer" };
export type RoomTopicsAction = { type: "openRoomTopics"; groupId: string; focus: RoomTopics["focus"] } | { type: "closeRoomTopics"; groupId: string };

export function withRoomTopics(state: AppState, action: Action): AppState {
  const open = state.roomTopics;
  if (action.type === "openRoomTopics" && state.activeView === "chat" && state.selectedId === action.groupId) {
    if (open?.groupId === action.groupId && open.focus === "list" && action.focus === "list") return state;
    return { ...state, roomTopics: { groupId: action.groupId, focus: action.focus } };
  }
  if (action.type === "select" && action.roomTopics) return { ...state, roomTopics: { groupId: action.id, focus: action.roomTopics } };
  if (open && (state.selectedId !== open.groupId || state.activeView !== "chat" || (action.type === "select" && !action.keepPanel) ||
    (action.type === "closeRoomTopics" && action.groupId === open.groupId) || (action.type === "openForkPanel" && !action.roomEntry))) {
    return { ...state, roomTopics: null };
  }
  return state;
}
