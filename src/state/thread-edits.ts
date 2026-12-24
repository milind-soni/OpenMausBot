import type { AppState, GroupTask } from "./store";

export function patchGroupTask(state: AppState, groupId: string, threadId: string, patch: Partial<GroupTask>): AppState {
  return {
    ...state,
    groups: state.groups.map((group) => group.id !== groupId ? group : {
      ...group,
      ...(Object.hasOwn(patch, "pinnedMessageId") && group.threadId === threadId ? { pinnedMessageId: patch.pinnedMessageId } : {}),
      tasks: (group.tasks ?? []).map((task) => task.threadId === threadId ? { ...task, ...patch } : task),
    }),
  };
}

export function pinGroupMessage(state: AppState, action: { groupId: string; threadId: string; messageId: string }): AppState {
  const pinnedMessageId = action.messageId || undefined;
  if (state.groups.find((group) => group.id === action.groupId)?.dm) {
    return { ...state, groups: state.groups.map((group) => group.id === action.groupId ? { ...group, pinnedMessageId } : group) };
  }
  return patchGroupTask(state, action.groupId, action.threadId, { pinnedMessageId });
}

export function pinGroupMessagePath(groups: readonly { id: string; dm?: boolean }[], action: { groupId: string; threadId: string }): string {
  return groups.find((group) => group.id === action.groupId)?.dm
    ? `/api/groups/${action.groupId}` : `/api/groups/${action.groupId}/tasks/${action.threadId}`;
}
