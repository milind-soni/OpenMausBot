import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Plus, X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { sameDrawnBots } from "@/lib/drawn-bots";
import { followBounds } from "@/lib/follow-bounds";
import { t } from "@/lib/i18n";
import { roomThreadAttention, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { foldClosedRuns, threadRowCloser, unfoldStep } from "@/lib/room-thread-close";
import type { Bot, Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Layer } from "../Layer";
import { roomThreadRowActions } from "../SidebarGroupThreadList";
import { isArchived, useRelativeNow } from "../SidebarThreadRow";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { useHiddenMark } from "./unread-offscreen";
import { FeedComposer } from "./FeedComposer";
import { RoomFeedRow, type FeedRowData } from "./RoomFeedRow";
import { useRoomThreads, type FeedThread } from "./use-room-threads";

function toRow(group: Group, { task, summary }: FeedThread, bots: readonly Bot[]): FeedRowData {
  const { waiting, unread } = roomThreadAttention(group, task, bots);
  return {
    threadId: task.threadId, title: task.title, speaker: summary.first.speaker, text: summary.first.text,
    clipped: summary.first.clipped, at: summary.first.at, replies: summary.replies, lastReplyAt: summary.lastReplyAt,
    repliers: summary.repliers, mark: waiting ? "waiting" : unread ? "unread" : null,
    working: roomThreadWorking(group, task.threadId), workingBotId: roomThreadSpeakerId(group, task.threadId),
    pinned: task.pinned === true, archived: isArchived(task), closedBy: threadRowCloser(task),
  };
}

type TopicListProps = { group: Group; selected: string | undefined; onPick: (id: string) => void; onRemove: (id: string) => void };

function TopicList({ group, selected, onPick, onRemove }: TopicListProps) {
  const dispatch = useStoreDispatch();
  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const you = useStoreSelector((s) => s.config?.profile?.name?.trim()) || t("room.feed.you");
  const now = useRelativeNow();
  const [archived, setArchived] = useState(false);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const { threads, failed, retry } = useRoomThreads(group, archived);
  const items = useMemo(() => threads && foldClosedRuns(threads.map((thread) => toRow(group, thread, bots)),
    (row) => Boolean(row.closedBy) && !row.mark && !row.working && !row.pinned && row.threadId !== selected, unfolded), [threads, group, bots, selected, unfolded]);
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
      : items.length === 0 ? <p className="p-3 text-sm text-ink-secondary">{t("task.empty")}</p>
      : <ol aria-label={t("room.feed.aria", { name: group.name })} className="flex flex-col gap-0.5">
        {items.map((item) => item.kind === "fold" ? <li key={item.key}>
          <button type="button" data-feed-fold={item.key} className="ui-button ui-button-sm ms-10" onClick={() => setUnfolded((prev) => new Set([...prev, ...unfoldStep(item)]))}>
            {item.threadIds.length === 1 ? t("room.feed.closedOne") : t("room.feed.closedMany", { count: item.threadIds.length })}</button>
        </li> : <RoomFeedRow key={item.row.threadId} row={item.row} groupId={group.id} bots={bots} you={you} now={now} open={item.row.threadId === selected} onOpen={onPick} actions={actions} />)}
      </ol>}
  </div>{hidden.dir && <JumpToLatestButton up={hidden.dir === "above"} label={t(hidden.dir === "above" ? "room.feed.unreadAbove" : "room.feed.unreadBelow")} onClick={hidden.jump} style={{ bottom: 12 }} />}</>;
}

export type TopicDrawerMode = "list" | "new";

export function RoomTopicsDrawer({ group, selected, mode, closing, chat, onPick, onRemove, onNew, onClose }: TopicListProps & {
  mode: TopicDrawerMode; closing: boolean; chat: RefObject<HTMLElement | null>; onNew: () => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const clip = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose, !closing);
  const remove = useCallback((id: string) => {
    onRemove(id);
    requestAnimationFrame(() => dialog.current?.focus({ preventScroll: true }));
  }, [onRemove]);
  useLayoutEffect(() => {
    const anchor = chat.current, frame = clip.current;
    if (!anchor || !frame) return;
    const place = () => {
      const { left, top, width, height } = anchor.getBoundingClientRect();
      Object.assign(frame.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    };
    place();
    return followBounds(anchor, place);
  }, [chat]);
  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const members = useMemo(() => bots.filter((bot) => group.memberIds.includes(bot.id)), [bots, group.memberIds]);
  return <Layer modal={!closing}><div className="ui-scrim-light fixed inset-0 z-40" inert={closing} aria-hidden={closing || undefined}
    onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={clip} className="pointer-events-none absolute overflow-clip">
      <aside ref={dialog} id="room-topics-drawer" role="dialog" aria-modal="true" aria-labelledby="room-topics-title" tabIndex={-1} data-closing={closing || undefined}
        className="room-topics-drawer pointer-events-auto absolute inset-y-0 left-0 flex w-full max-w-[440px] flex-col border-r border-hairline bg-panel text-ink shadow-2xl">
        <header className="flex items-center gap-2 px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id="room-topics-title" className="text-[17px] font-semibold">{t(mode === "new" ? "task.newShort" : "room.topics")}</h2>
            <p className="truncate text-[12px] text-ink-secondary">{group.name}</p>
          </div>
          {mode === "list" && <button type="button" className="ui-icon-button" aria-label={t("task.newShort")} title={t("task.newShort")} onClick={onNew}><Plus size={16} /></button>}
          <button type="button" className="ui-icon-button" aria-label={t("common.close")} onClick={onClose}><X size={16} /></button>
        </header>
        {mode === "new" ? <div className="min-h-0 overflow-y-auto p-3"><FeedComposer group={group} members={members} onStarted={onClose} /></div>
          : <TopicList group={group} selected={selected} onPick={onPick} onRemove={remove} />}
      </aside>
    </div>
  </div></Layer>;
}
