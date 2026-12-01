import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessagesSquare, Plus } from "lucide-react";
import { useViewerEmail } from "@/lib/default-bot";
import { sameDrawnBots } from "@/lib/drawn-bots";
import { t } from "@/lib/i18n";
import { rememberRoomThread, roomEntryThread } from "@/lib/last-room-thread";
import { catchUpOldMarks, openFeedThread } from "@/lib/room-feed";
import { closeRoomPanel, openRoomPanel } from "@/lib/room-panel";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import type { Group } from "@/state/store";
import { GroupView } from "../GroupView";
import { useHeldMenuMotion } from "../MenuMotion";
import { RoomTopicsDrawer } from "./RoomTopicsDrawer";
import { ThreadPanelHeading } from "./ThreadPanelHeading";
import { useThreadTurnStart } from "./thread-turn-start";
import { useRoomWorkStatuses } from "./use-room-work";

export function RoomConversation({ group }: { group: Group }) {
  const store = useStoreRef(), { dispatch } = store;
  const viewer = useViewerEmail();
  const panel = useStoreSelector((s) => s.forkPanel);
  const since = useStoreSelector((s) => s.config?.features?.roomFeedSince);
  const selected = panel?.kind === "group" && panel.ownerId === group.id ? panel : null;
  const task = group.tasks?.find((item) => item.threadId === selected?.threadId);
  const turnStartedAt = useThreadTurnStart(group, task);
  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const work = useRoomWorkStatuses(group.id, bots);
  const drawer = useStoreSelector((s) => s.roomTopics?.groupId === group.id ? s.roomTopics : null);
  const motion = useHeldMenuMotion(drawer);
  const [removed, setRemoved] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const chat = useRef<HTMLDivElement>(null);
  const list = () => dispatch({ type: "openRoomTopics", groupId: group.id, focus: "list" });
  const newTopic = () => dispatch({ type: "openRoomTopics", groupId: group.id, focus: "composer" });
  useLayoutEffect(() => { if (drawer) closeRoomPanel(); }, [drawer]);
  useEffect(() => {
    const room = store.state().groups.find((item) => item.id === group.id);
    if (room) void catchUpOldMarks(room, since, (updated) => dispatch({ type: "groupPatched", group: updated }));
  }, [store, group.id, since, dispatch]);

  const exists = Boolean(task) || (selected !== null && !group.tasks && selected.threadId === group.threadId);
  const shownId = exists ? selected?.threadId : undefined;
  const archived = task?.archivedAt !== undefined;
  useEffect(() => {
    if (shownId) rememberRoomThread(viewer, group.id, archived ? null : shownId);
  }, [group.id, shownId, archived, viewer]);
  const waitingForEntry = !shownId && (!panel || Boolean(selected));
  const next = waitingForEntry && viewer !== undefined ? roomEntryThread(group, viewer, removed) : undefined;
  useEffect(() => {
    if (next) dispatch({ ...openFeedThread(group.id, next), roomEntry: true });
    else if (selected && !exists && viewer !== undefined) dispatch({ type: "closeForkPanel" });
  }, [dispatch, group.id, next, selected, exists, viewer]);

  const leave = useCallback((id: string) => {
    if (selected?.threadId !== id) return;
    setRemoved(id);
    rememberRoomThread(viewer, group.id, null);
    dispatch({ type: "closeForkPanel" });
  }, [dispatch, group.id, selected?.threadId, viewer]);
  const dismiss = useCallback(() => dispatch({ type: "closeRoomTopics", groupId: group.id }), [dispatch, group.id]);
  const close = useCallback(() => { dismiss(); trigger.current?.focus(); }, [dismiss]);
  const settings = () => { dismiss(); openRoomPanel(group.id, trigger.current); };
  const pick = (id: string) => {
    setRemoved(null);
    if (selected?.threadId !== id) dispatch(openFeedThread(group.id, id, true));
    else { dismiss(); chat.current?.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus(); }
  };
  const ready = selected && exists && !selected.loading && !selected.loadFailed;
  const focusLoad = selected?.focusComposer && ready ? selected.loadId : null;
  useEffect(() => { if (focusLoad) chat.current?.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea:not([disabled])')?.focus(); }, [focusLoad]);
  const opened: Group | null = ready ? { ...group, threadId: selected.threadId, messages: selected.messages, hasMore: false,
    working: task?.working ?? false, busyBotId: task?.busyBotId ?? null, turnStartedAt, pinnedCwd: task?.pinnedCwd, pinnedMessageId: task?.pinnedMessageId } : panel && !selected ? group : null;
  const controls = <>
    <button ref={trigger} type="button" data-room-topics="" aria-haspopup="dialog" aria-expanded={drawer !== null} aria-controls={drawer ? "room-topics-drawer" : undefined}
      className="ui-button ui-button-sm shrink-0 gap-1.5" onClick={list}><MessagesSquare size={15} aria-hidden="true" />{t("room.topics")}</button>
    <button type="button" data-room-new-topic="" className="ui-icon-button shrink-0" title={t("task.newShort")} aria-label={t("task.newShort")} onClick={newTopic}><Plus size={16} /></button>
    {task && opened && <ThreadPanelHeading key={task.threadId} group={group} task={task} messages={opened.messages} working={Boolean(task.working || task.busyBotId)} work={work.get(task.threadId)} compact onClose={() => leave(task.threadId)} />}
  </>;
  return <div ref={chat} data-room-chat={group.id} data-room-chat-thread={opened?.threadId} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
    {opened ? <GroupView key={opened.threadId} group={opened} inForkPanel={Boolean(selected)} topics={controls} /> : <>
      <header className="flex items-center gap-2 px-5 py-3"><strong className="min-w-0 truncate text-[15px]">{group.name}</strong>{controls}</header>
      <div className="m-auto flex items-center gap-2 text-sm text-ink-secondary" role="status">
        {selected?.loadFailed ? <>{t("chat.forkUnavailable")} <button type="button" className="ui-button ui-button-sm" onClick={() => dispatch(openFeedThread(group.id, selected.threadId))}>{t("chat.retry")}</button></>
          : t(viewer === undefined || selected || next ? "history.loading" : "task.empty")}
      </div>
    </>}
    {motion.shown && motion.value && <RoomTopicsDrawer group={group} bots={bots} work={work} request={motion.value} closing={motion.closing} selected={opened?.threadId}
      onPick={pick} onRemove={leave} onClose={close} onDismiss={dismiss} onSettings={settings} onNew={newTopic} />}
  </div>;
}
