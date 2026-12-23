import type { GroupTask } from "../shared/wire.ts";
import { taskIn } from "./thread-lookup.ts";
import { settleRoomThreadClose } from "./room-thread-close.ts";
import type { GroupRecord, Store } from "./store.ts";

export function groupTasks(group: GroupRecord | undefined): GroupTask[] {
  return group?.dm ? [] : (group?.tasks ?? []);
}

export function activeGroupTask(group: GroupRecord | undefined): GroupTask | undefined {
  return group ? taskIn(group.tasks, group.threadId) : undefined;
}

export function groupTaskByThread(group: GroupRecord | undefined, threadId: string): GroupTask | undefined {
  return group?.dm ? undefined : taskIn(group?.tasks, threadId);
}

export function mirrorActiveGroupTask(group: GroupRecord, task: GroupTask): void {
  Object.assign(group, { threadId: task.threadId, pinnedCwd: task.pinnedCwd, pinnedMessageId: task.pinnedMessageId,
    lastReadMessageId: task.lastReadMessageId });
}

/** Pins or clears a message on one room thread, keeping the active thread's pin mirrored on the room record. */
export function applyGroupTaskPinnedMessage(group: GroupRecord, task: GroupTask, patch: { pinnedMessageId?: string | null }): void {
  if (!Object.hasOwn(patch, "pinnedMessageId")) return;
  if (patch.pinnedMessageId === null || patch.pinnedMessageId === "") delete task.pinnedMessageId;
  else if (patch.pinnedMessageId !== undefined) task.pinnedMessageId = patch.pinnedMessageId;
  if (task.threadId !== group.threadId) return;
  if (task.pinnedMessageId) group.pinnedMessageId = task.pinnedMessageId;
  else delete group.pinnedMessageId;
}

export function migrateGroupTaskRead(group: GroupRecord, active: GroupTask): boolean {
  let changed = false;
  if (group.lastReadMessageId && !active.lastReadMessageId) {
    active.lastReadMessageId = group.lastReadMessageId;
    changed = true;
  }
  if (group.unread && !group.tasks?.some((task) => task.unread)) {
    active.unread = true;
    changed = true;
  }
  return changed;
}

export function syncGroupReadPatch(group: GroupRecord, patch: Partial<Pick<GroupRecord, "unread" | "lastReadMessageId">>): void {
  if (group.dm) return;
  const active = taskIn(group.tasks, group.threadId);
  if (patch.unread !== undefined) {
    if (active) {
      active.unread = patch.unread;
      if (!patch.unread) delete active.manualUnread;
    }
    group.unread = Boolean(group.tasks?.some((task) => task.unread));
  }
  if (patch.lastReadMessageId && active) active.lastReadMessageId = patch.lastReadMessageId;
}

export function setGroupTaskRead(group: GroupRecord, task: GroupTask, unread: boolean, lastReadMessageId?: string, manual = false): void {
  task.unread = unread;
  if (!unread) delete task.manualUnread;
  else if (manual) task.manualUnread = true;
  group.unread = Boolean(group.tasks?.some((candidate) => candidate.unread));
  if (!unread && lastReadMessageId) {
    task.lastReadMessageId = lastReadMessageId;
    if (task.threadId === group.threadId) group.lastReadMessageId = lastReadMessageId;
  }
}

export function refreshGroupUnread(group: GroupRecord): void {
  group.unread = Boolean(group.tasks?.some((task) => task.unread));
}

/** A turn's end, however it ended: a close its bot asked for takes effect now, and the thread stays unread until read. */
export function markGroupThreadUnreadAfterTurn(store: Pick<Store, "patchGroup" | "markGroupThreadUnread" | "groupTaskByThread" | "patchGroupTask">,
  groupId: string, threadId: string, busyBotId: string | null): void {
  store.patchGroup(groupId, { busyBotId });
  store.markGroupThreadUnread(groupId, threadId, true);
  settleRoomThreadClose(store, groupId, threadId);
}
