import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { X } from "lucide-react";
import { groupDisplayName } from "@/lib/group-name";
import { popoverClosesOnKey } from "@/hooks/use-popover-dismiss";
import { t } from "@/lib/i18n";
import { foldClosedRuns, unfoldStep } from "@/lib/room-thread-close";
import type { WorkStatus } from "@/lib/room-work";
import type { Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { isArchived, useRelativeNow } from "../SidebarThreadRow";
import { canRenameGroupThread } from "../thread-rename";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { feedRow, foldsAway, sameFeedBots } from "./feed-rows";
import { RoomFeedRow } from "./RoomFeedRow";
import { useHiddenMark } from "./unread-offscreen";
import { useRoomThreads } from "./use-room-threads";

const noop = () => {};

/** A quick switcher over a room's threads, inside the thread open beside its feed, so a person can move between threads
 * without going back to the feed. Newest first; each row is the feed's row (its first line, its last reply, how many
 * replies and when the last came) with the feed's unread marks, folded closed threads, work statuses and a right-click
 * rename action; the full thread menu stays in the thread's own header. Picking a row switches the thread; Escape or a
 * click outside closes the drawer. */
export function RoomTopicsDrawer({ group, work, selected, trigger, onPick, onClose }: {
  group: Group;
  work: ReadonlyMap<string, WorkStatus>;
  /** The thread open now, marked as such and never folded away. */
  selected: string;
  /** The Topics button: pressing it toggles the drawer, so it doesn't count as outside. */
  trigger: RefObject<HTMLElement | null>;
  onPick: (threadId: string) => void;
  /** `refocus`: put the focus back on the Topics button (Escape, the close button), not on what a click landed on. */
  onClose: (refocus: boolean) => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const dispatch = useStoreDispatch();
  const bots = useStoreSelector((state) => state.bots, sameFeedBots);
  const you = useStoreSelector((state) => state.config?.profile?.name?.trim()) || t("room.feed.you");
  const yourPicture = useStoreSelector((state) => state.config?.profile?.avatarUrl) || undefined;
  const now = useRelativeNow();
  const canRename = canRenameGroupThread(group, bots);
  const rename = useCallback((task: { threadId: string }, title: string) => {
    dispatch({ type: "renameGroupTask", groupId: group.id, threadId: task.threadId, title });
  }, [dispatch, group.id]);
  const hasArchived = (group.tasks ?? []).some(isArchived);
  const [showArchived, setShowArchived] = useState(false);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const { threads, failed, retry } = useRoomThreads(group, showArchived && hasArchived);
  // The feed's rows, newest first; under each first line only its last reply, to keep the list quick to scan.
  const items = useMemo(() => threads && foldClosedRuns(
    threads.map((thread) => feedRow(group, thread, bots, work.get(thread.task.threadId), 1)).reverse(),
    (row) => foldsAway(row, selected), unfolded), [threads, group, bots, work, selected, unfolded]);
  const hidden = useHiddenMark(scroll, { changed: items, bottomInset: 0, beforeJump: noop });

  useLayoutEffect(() => { dialog.current?.focus({ preventScroll: true }); }, []);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || dialog.current?.contains(target) || trigger.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-tour-card], [data-thread-context-menu]")) return;
      closeRef.current(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (!popoverClosesOnKey(event)) return;
      const target = event.target;
      if (target instanceof Node && target !== document.body && !dialog.current?.contains(target) && !trigger.current?.contains(target)) return;
      event.preventDefault();
      closeRef.current(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [trigger]);

  return <div className="ui-scrim-light pointer-events-none absolute inset-0 z-40 overflow-clip">
    <aside ref={dialog} id="room-topics-drawer" role="dialog" aria-labelledby="room-topics-title" tabIndex={-1}
      className="room-topics-drawer pointer-events-auto absolute inset-y-0 start-0 flex w-full max-w-[440px] flex-col border-e border-hairline bg-panel text-ink shadow-2xl outline-none">
      <header className="flex shrink-0 items-center gap-2 py-2.5 ps-4 pe-3">
        <div className="min-w-0 flex-1">
          <h2 id="room-topics-title" className="truncate text-[15px] font-semibold leading-5">{t("room.topics")}</h2>
          <p dir="auto" className="truncate text-[12px] leading-4 text-ink-secondary">{groupDisplayName(group)}</p>
        </div>
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("common.close")} title={t("common.close")} onClick={() => onClose(true)}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div ref={scroll} onScroll={hidden.measure} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
        {hasArchived && threads !== null && <button type="button" data-feed-archived-toggle="" aria-pressed={showArchived} onClick={() => setShowArchived((shown) => !shown)}
          className="mx-auto my-1 flex h-7 items-center rounded-md px-2 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">
          {t(showArchived ? "room.feed.hideArchived" : "room.feed.showArchived")}
        </button>}
        {failed ? <p role="alert" className="flex items-center gap-2 p-3 text-[13px] text-ink-secondary">
          {t("room.feed.loadFailed")}<button type="button" className="ui-button ui-button-sm" onClick={retry}>{t("chat.retry")}</button>
        </p>
          : !items ? <p role="status" className="p-3 text-[13px] text-ink-secondary">{t("history.loading")}</p>
            : items.length === 0 ? <p className="p-3 text-[13px] text-ink-secondary">{t("task.empty")}</p>
              : <ol aria-label={t("room.feed.aria", { name: groupDisplayName(group) })} className="flex flex-col gap-0.5">
                {items.map((item) => item.kind === "fold" ? <li key={`fold:${item.key}`} className="flex">
                  <button type="button" data-feed-fold={item.key}
                    // Newest first here, so the newest of a fold are at its start; a press opens those, as in the feed.
                    onClick={() => setUnfolded((shown) => new Set([...shown, ...unfoldStep({ threadIds: [...item.threadIds].reverse() })]))}
                    className="ms-12 flex h-8 touch:h-10 items-center rounded-md px-2 text-[13px] font-medium leading-[18px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
                    {item.threadIds.length === 1 ? t("room.feed.closedOne") : t("room.feed.closedMany", { count: item.threadIds.length })}
                  </button>
                </li> : <RoomFeedRow key={item.row.threadId} row={item.row} groupId={group.id} bots={bots} you={you} yourPicture={yourPicture} now={now}
                  open={item.row.threadId === selected} onOpen={onPick} onRename={canRename ? rename : undefined} />)}
              </ol>}
      </div>
      {hidden.dir && <JumpToLatestButton up={hidden.dir === "above"} label={t(hidden.dir === "above" ? "room.feed.unreadAbove" : "room.feed.unreadBelow")}
        onClick={hidden.jump} style={{ bottom: 12 }} />}
    </aside>
  </div>;
}
