import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, Settings, X } from "lucide-react";
import { popoverClosesOnKey } from "@/hooks/use-popover-dismiss";
import type { WorkStatus } from "@/lib/room-work";
import { useAdvancedMode } from "@/lib/interface-mode";
import { simpleRoomHeader } from "@/lib/room-panel";
import type { RoomTopics } from "@/state/room-topics";
import { t } from "@/lib/i18n";
import { roomThreadAttention, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { foldClosedRuns, threadRowCloser, unfoldStep } from "@/lib/room-thread-close";
import type { Bot, Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { roomThreadRowActions } from "../SidebarGroupThreadList";
import { isArchived, useRelativeNow } from "../SidebarThreadRow";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { useHiddenMark } from "./unread-offscreen";
import { FeedComposer } from "./FeedComposer";
import { RoomFeedRow, type FeedRowData } from "./RoomFeedRow";
import { useRoomThreads, type FeedThread } from "./use-room-threads";

function toRow(group: Group, { task, summary }: FeedThread, bots: readonly Bot[], work?: WorkStatus): FeedRowData {
  const { waiting, unread } = roomThreadAttention(group, task, bots);
  return {
    threadId: task.threadId, title: task.title, speaker: summary.first.speaker, text: summary.first.text,
    clipped: summary.first.clipped, at: summary.first.at, replies: summary.replies, lastReplyAt: summary.lastReplyAt,
    repliers: summary.repliers, work, mark: waiting && !work?.someoneElse ? "waiting" : unread ? "unread" : null,
    working: roomThreadWorking(group, task.threadId), workingBotId: roomThreadSpeakerId(group, task.threadId),
    pinned: task.pinned === true, archived: isArchived(task), closedBy: threadRowCloser(task),
  };
}

type TopicListProps = { group: Group; bots: Bot[]; work: ReadonlyMap<string, WorkStatus>; selected?: string; onPick: (id: string) => void; onRemove: (id: string) => void };

function TopicList({ group, bots, work, selected, onPick, onRemove }: TopicListProps) {
  const dispatch = useStoreDispatch();
  const team = useStoreSelector((s) => Boolean(s.config?.team));
  const you = useStoreSelector((s) => s.config?.profile?.name?.trim()) || t("room.feed.you");
  const yourPicture = useStoreSelector((s) => s.config?.profile?.avatarUrl) || undefined;
  const now = useRelativeNow();
  const [archived, setArchived] = useState(false);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const { threads, failed, retry } = useRoomThreads(group, archived);
  const items = useMemo(() => threads && foldClosedRuns(threads.map((thread) => toRow(group, thread, bots, work.get(thread.task.threadId))),
    (row) => Boolean(row.closedBy) && !row.mark && !row.working && !row.pinned && row.threadId !== selected, unfolded), [threads, group, bots, work, selected, unfolded]);
  const scroll = useRef<HTMLDivElement>(null);
  const hidden = useHiddenMark(scroll, items);
  const actions = useMemo(() => {
    const room = roomThreadRowActions(group.id, dispatch);
    return { ...room, deletable: (group.tasks?.length ?? 1) > 1,
      onDelete: (task: Parameters<typeof room.onDelete>[0]) => { onRemove(task.threadId); room.onDelete(task); },
      onArchive: (task: Parameters<typeof room.onArchive>[0], at: number | null) => { if (at !== null) onRemove(task.threadId); room.onArchive(task, at); } };
  }, [group.id, group.tasks?.length, dispatch, onRemove]);
  return <><div ref={scroll} onScroll={hidden.measure} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
    {group.tasks?.some(isArchived) && <button type="button" className="ui-button ui-button-sm my-2" data-feed-archived-toggle="" aria-pressed={archived} onClick={() => setArchived(!archived)}>
      {t(archived ? "room.feed.hideArchived" : "room.feed.showArchived")}</button>}
    {failed ? <p role="alert" className="p-3 text-sm text-ink-secondary">{t("room.feed.loadFailed")} <button type="button" className="ui-button ui-button-sm" onClick={retry}>{t("chat.retry")}</button></p>
      : !items ? <p role="status" className="p-3 text-sm text-ink-secondary">{t("history.loading")}</p>
      : items.length === 0 ? <div className="p-3 text-sm text-ink-secondary"><p>{t("task.empty")}</p>
        {team && <p data-feed-split-hint="" className="mt-1 text-ink-tertiary">{t("room.feed.splitHint")}</p>}</div>
      : <ol aria-label={t("room.feed.aria", { name: group.name })} className="flex flex-col gap-0.5">
        {items.map((item) => item.kind === "fold" ? <li key={item.key}>
          <button type="button" data-feed-fold={item.key} className="ui-button ui-button-sm ms-10" onClick={() => setUnfolded((prev) => new Set([...prev, ...unfoldStep(item)]))}>
            {item.threadIds.length === 1 ? t("room.feed.closedOne") : t("room.feed.closedMany", { count: item.threadIds.length })}</button>
        </li> : <RoomFeedRow key={item.row.threadId} row={item.row} groupId={group.id} bots={bots} you={you} yourPicture={yourPicture} now={now} open={item.row.threadId === selected} onOpen={onPick} actions={actions} />)}
      </ol>}
  </div>{hidden.dir && <JumpToLatestButton up={hidden.dir === "above"} label={t(hidden.dir === "above" ? "room.feed.unreadAbove" : "room.feed.unreadBelow")} onClick={hidden.jump} style={{ bottom: 12 }} />}</>;
}

export function RoomTopicsDrawer({ group, bots, work, selected, request, closing, onPick, onRemove, onNew, onClose, onDismiss, onSettings }: TopicListProps & {
  request: RoomTopics; closing: boolean; onNew: () => void; onClose: () => void; onDismiss: () => void; onSettings: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const composing = request.focus === "composer";
  const showSettings = simpleRoomHeader({ group, advanced: useAdvancedMode(), remoteClient: window.ogb?.remoteClient?.active === true });
  const remove = useCallback((id: string) => {
    onRemove(id);
    requestAnimationFrame(() => dialog.current?.focus({ preventScroll: true }));
  }, [onRemove]);
  useLayoutEffect(() => {
    if (closing || !dialog.current) return;
    const field = request.focus === "composer" && dialog.current.querySelector<HTMLTextAreaElement>("textarea:not([disabled])");
    (field || dialog.current).focus({ preventScroll: true });
  }, [request, closing]);
  useEffect(() => {
    if (closing) return;
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-look="app"]') && !target.closest("[data-sidebar-room]") && !dialog.current?.contains(target)) onDismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (!popoverClosesOnKey(event) || !(event.target instanceof Element) || !(dialog.current?.contains(event.target) || event.target.closest("[data-sidebar-room]"))) return;
      event.preventDefault(); onClose();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [closing, onClose, onDismiss]);
  const members = useMemo(() => bots.filter((bot) => group.memberIds.includes(bot.id)), [bots, group.memberIds]);
  return <div className="ui-scrim-light pointer-events-none absolute inset-0 z-40 overflow-clip" inert={closing} aria-hidden={closing || undefined}>
    <aside ref={dialog} id="room-topics-drawer" role="dialog" aria-labelledby="room-topics-title" tabIndex={-1} data-closing={closing || undefined}
      className="room-topics-drawer pointer-events-auto absolute inset-y-0 left-0 flex w-full max-w-[440px] flex-col border-r border-hairline bg-panel text-ink shadow-2xl">
      <header className="flex items-center gap-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 id="room-topics-title" className="text-[17px] font-semibold">{t(composing ? "task.newShort" : "room.topics")}</h2>
          <p className="truncate text-[12px] text-ink-secondary">{group.name}</p>
        </div>
        {!composing && showSettings && <button type="button" className="ui-icon-button" aria-label={t("room.panel.openAria", { name: group.name })} title={t("room.panel.open")} onClick={onSettings}><Settings size={16} /></button>}
        {!composing && <button type="button" className="ui-icon-button" aria-label={t("task.newShort")} title={t("task.newShort")} onClick={onNew}><Plus size={16} /></button>}
        <button type="button" className="ui-icon-button" aria-label={t("common.close")} onClick={onClose}><X size={16} /></button>
      </header>
      {composing ? <div className="min-h-0 overflow-y-auto p-3"><FeedComposer group={group} members={members} /></div>
        : <TopicList group={group} bots={bots} work={work} selected={selected} onPick={onPick} onRemove={remove} />}
    </aside>
  </div>;
}
