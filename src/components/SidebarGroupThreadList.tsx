import { useMemo, useRef, useState, type Dispatch } from "react";
import type { Action, Group } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { activeLocale, t } from "@/lib/i18n";
import { roomThreadAttention, roomThreadWorking } from "@/lib/room-threads";
import { groupDisplayName } from "@/lib/group-name";
import { setRoomThreadClosed, threadRowCloser } from "@/lib/room-thread-close";
import { setRoomThreadOwner } from "@/lib/room-thread-owner";
import { BulkSelectFilters, ThreadListFooter, deleteThreadsInBulk, useBulkSelect } from "./BulkSelectBar";
import { SidebarThreadRow, stampClock, threadRecency, useRelativeNow, useRevealedThreadRow, visibleSidebarThreads } from "./SidebarThreadRow";
import { sortSidebarThreads, useSidebarView } from "@/lib/sidebar-view";

/** The store actions behind a room's thread-row menu, for every list that draws that room's threads. */
export function roomThreadRowActions(groupId: string, dispatch: Dispatch<Action>) {
  return {
    onRename: (task: { threadId: string }, title: string) => dispatch({ type: "renameGroupTask", groupId, threadId: task.threadId, title }),
    onDelete: (task: { threadId: string }) => dispatch({ type: "deleteGroupTask", groupId, threadId: task.threadId }),
    onPin: (task: { threadId: string }, pinned: boolean) => dispatch({ type: "pinGroupTask", groupId, threadId: task.threadId, pinned }),
    onArchive: (task: { threadId: string }, archivedAt: number | null) => dispatch({ type: "archiveGroupTask", groupId, threadId: task.threadId, archivedAt }),
    onSetClosed: (task: { threadId: string }, closed: boolean) => setRoomThreadClosed(groupId, task.threadId, closed, dispatch),
    onSetOwner: (task: { threadId: string }, owner: import("@/state/store").RoomThreadOwner | null) => setRoomThreadOwner(groupId, task.threadId, owner, dispatch),
  };
}

export function GroupThreadList({ group, selected, query = "" }: { group: Group; selected: boolean; query?: string }) {
  const { bots, revealThread } = useStoreSelector((state) => ({ bots: state.bots, revealThread: state.revealThread }), sameFields);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow(), threadSort = useSidebarView().threads;
  const [showAll, setShowAll] = useState(false);
  const tasks = (group.tasks ?? [{ threadId: group.threadId, title: groupDisplayName(group), createdAt: group.createdAt }]).map((task) => {
    const { waiting, unread } = roomThreadAttention(group, task, bots);
    return { ...task, busy: roomThreadWorking(group, task.threadId), unread, activity: waiting ? "waiting-on-you" as const : undefined, closedBy: undefined, closer: threadRowCloser(task) };
  });
  const bulk = useBulkSelect();
  // A closed room thread stays in the list, marked; only the feed folds them.
  const visible = sortSidebarThreads(visibleSidebarThreads(tasks, group.threadId, query, [], showAll || bulk.active, [], undefined, 6, threadSort), threadSort)
    .map(({ closer, ...task }) => ({ ...task, closedBy: closer }));
  const selection = bulk.forRows(visible);
  useRevealedThreadRow(revealThread, selected ? group.threadId : null);
  const latest = useRef(group);
  latest.current = group;
  const groupId = group.id;
  const actions = useMemo(() => ({
    onSelect: (task: { threadId: string }) => {
      if (task.threadId !== latest.current.threadId) dispatch({ type: "switchGroupTask", groupId, threadId: task.threadId });
      else dispatch({ type: "select", id: groupId });
    },
    ...roomThreadRowActions(groupId, dispatch),
  }), [groupId, dispatch]);
  const locale = activeLocale();
  return <div className="mb-2 space-y-0.5" role="group" aria-label={t("task.namedList", { name: groupDisplayName(group) })}>
    {bulk.active && <BulkSelectFilters rows={visible} selected={selection} now={now} onChange={bulk.setSelected} onDone={bulk.finish} />}
    {visible.map((task) => <SidebarThreadRow key={task.threadId} task={task} ownerId={group.id} current={selected && task.threadId === group.threadId}
      now={stampClock(threadRecency(task), now)} locale={locale} {...actions} selectMode={bulk.active} checked={selection.has(task.threadId)} onToggleSelect={bulk.toggle} />)}
    <ThreadListFooter bulk={bulk} rows={visible} selected={selection} total={tasks.length} canShowAll={!query && !showAll && tasks.length > visible.length} canSelect={tasks.length > 1 && !group.dm}
      onShowAll={() => setShowAll(true)} maxDeletable={tasks.length - 1} freshConversation={false} onDelete={(threadIds) => deleteThreadsInBulk({ groupId }, threadIds, dispatch)}
      onArchive={(threadIds) => threadIds.forEach((threadId) => dispatch({ type: "archiveGroupTask", groupId, threadId, archivedAt: Date.now() }))} />
  </div>;
}
