import { groupDisplayName } from "@/lib/group-name";
import { ArrowLeft, MessagesSquare, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useViewerEmail } from "@/lib/default-bot";
import { rememberRoomThread } from "@/lib/last-room-thread";
import { openFeedThread, roomFeedShows } from "@/lib/room-feed";
import { cn } from "@/lib/cn";
import { useInboxPanel } from "@/state/inbox";
import { currentTaskBot, type Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { QuickActionsInMenuContext } from "./message-menu";
import { openInboxWork } from "@/state/inbox";
import { RoomTopicsDrawer } from "./room-feed/RoomTopicsDrawer";
import { ThreadPanelHeading } from "./room-feed/ThreadPanelHeading";
import { useTeamShell } from "@/lib/team-shell";
import { postTitle, wordsOf } from "./team/post-title";
import { ROUND_BUTTON } from "./team/look";
import { TeamHeader } from "./team/TeamHeader";
import { useRoomFeedHere } from "./room-feed/use-room-feed";
import { useThreadTurnStart } from "./room-feed/thread-turn-start";
import { useRoomWorkStatuses } from "./room-feed/use-room-work";
import { FEED_MIN_WIDTH } from "./room-feed/feed-fit";
import { PANEL_MIN_WIDTH, readPanelWidth, useComputerPanelResize } from "./computer-panel-resize";

const PANEL_WIDTH_KEY = "omb-thread-panel-width";
const PANEL_DEFAULT_WIDTH = 440;
const BESIDE_INBOX_DEFAULT_MAX = 400;
const EMPTY_BOTS: Bot[] = [];

/** Any thread beside the chat: a fork, and where the server has the room feed, the room thread a feed row or the Inbox
 * opened. `full`: that room thread takes the feed's place, because the two don't fit side by side; its back button
 * returns to the feed. */
export function ForkPanel({ full = false }: { full?: boolean }) {
  const dispatch = useStoreDispatch();
  const { panel, bot, group, feedRoomId, workBots, roomShown } = useStoreSelector((state) => {
    const forkPanel = state.forkPanel;
    if (!forkPanel) {
      return { panel: null, bot: undefined, group: undefined, feedRoomId: undefined, workBots: EMPTY_BOTS, roomShown: false };
    }
    const panelBot = forkPanel.kind === "bot" ? state.bots.find((candidate) => candidate.id === forkPanel.ownerId) : undefined;
    const panelGroup = forkPanel.kind === "group" ? state.groups.find((candidate) => candidate.id === forkPanel.ownerId) : undefined;
    return {
      panel: forkPanel,
      bot: panelBot,
      group: panelGroup,
      feedRoomId: panelGroup && roomFeedShows(state.config, panelGroup) ? panelGroup.id : undefined,
      workBots: panelGroup && !panelGroup.dm ? state.bots : EMPTY_BOTS,
      roomShown: Boolean(panelGroup && state.activeView === "chat" && state.selectedId === panelGroup.id),
    };
  }, sameFields);
  const asideRef = useRef<HTMLElement>(null);
  const focusedLoad = useRef<string | undefined>(undefined);
  const beside = useRoomFeedHere(), shell = useTeamShell();
  const inboxOpen = useInboxPanel().open;
  // Beside the Inbox the thread starts narrower, so the chat keeps the 440 it has beside any other side panel, and a
  // width dragged there is kept apart from the one without the Inbox.
  const resize = useComputerPanelResize({
    key: inboxOpen ? `${PANEL_WIDTH_KEY}-beside-inbox` : PANEL_WIDTH_KEY,
    defaultWidth: inboxOpen ? Math.min(readPanelWidth(PANEL_WIDTH_KEY, PANEL_DEFAULT_WIDTH), BESIDE_INBOX_DEFAULT_MAX) : PANEL_DEFAULT_WIDTH,
    chatMin: panel?.kind === "group" ? FEED_MIN_WIDTH : undefined,
  });
  const width = resize.panelWidth;
  useLayoutEffect(() => {
    const aside = asideRef.current;
    if (!panel?.focusComposer || !aside) return;
    if (focusedLoad.current === panel.loadId && document.activeElement !== aside) return;
    focusedLoad.current = panel.loadId;
    (aside.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea:not([disabled])') ?? aside).focus();
  }, [panel?.focusComposer, panel?.loadId, panel?.loading]);
  const viewer = useViewerEmail();
  const threadId = panel?.threadId;
  useEffect(() => {
    if (feedRoomId && threadId) rememberRoomThread(viewer, feedRoomId, threadId);
  }, [viewer, feedRoomId, threadId]);
  const turnStartedAt = useThreadTurnStart(group, group?.tasks?.find((candidate) => candidate.threadId === panel?.threadId));
  const works = useRoomWorkStatuses(group?.dm ? null : group?.id, workBots);
  const work = works.get(panel?.threadId ?? "") ?? null;
  // The Topics drawer belongs to the thread it was opened over: another thread opening closes it.
  const [topicsOver, setTopicsOver] = useState<string | null>(null);
  const topicsRef = useRef<HTMLButtonElement>(null);
  const closeTopics = useCallback((refocus: boolean) => {
    setTopicsOver(null);
    if (refocus) topicsRef.current?.focus();
  }, []);
  useEffect(() => { setTopicsOver(null); }, [threadId]);
  if (!panel) return null;
  const botTask = bot?.tasks?.find((candidate) => candidate.threadId === panel.threadId);
  const groupTask = group?.tasks?.find((candidate) => candidate.threadId === panel.threadId);
  const task = botTask ?? groupTask;
  const openedBot = bot && botTask ? { ...currentTaskBot(bot, panel.threadId), messages: panel.messages, activeLeafId: panel.activeLeafId, hasMore: false } : null;
  const openedGroup = group && groupTask ? { ...group, threadId: panel.threadId, messages: panel.messages, hasMore: false,
    working: groupTask.working ?? false, busyBotId: groupTask.busyBotId ?? null,
    turnStartedAt, pinnedCwd: groupTask.pinnedCwd, pinnedMessageId: groupTask.pinnedMessageId } : null;
  const fork = !beside || Boolean(task?.origin);
  const replies = shell && !fork && Boolean(group);
  const first = replies ? panel.messages.find((message) => message.text) : undefined;
  const label = replies ? t("room.feed.replies") : fork ? t("chat.forkPanel") : t("room.thread.panel");
  const close = () => {
    if (feedRoomId) rememberRoomThread(viewer, feedRoomId, null);
    dispatch({ type: "closeForkPanel" });
    if (replies) restoreFeedFocus(panel.threadId);
  };
  const roomThread = beside && !fork && Boolean(group);
  const inPlace = full && roomThread;
  // A room thread beside its feed switches to another of the room's threads from here, without going back to the feed.
  const topics = roomThread && Boolean(feedRoomId);
  const topicsOpen = topics && topicsOver === panel.threadId;
  const pickTopic = (threadId: string) => {
    setTopicsOver(null);
    if (threadId !== panel.threadId) dispatch(openFeedThread(panel.ownerId, threadId, true));
    else asideRef.current?.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea:not([disabled])')?.focus();
  };

  return (
    <aside ref={asideRef} tabIndex={panel.focusComposer ? -1 : undefined} aria-label={label} data-thread-panel={panel.threadId}
      data-feed-area={roomThread ? "" : undefined} data-thread-in-place={inPlace ? "" : undefined}
      style={beside && !inPlace ? { width, ["--side-panel-w" as string]: `${width}px` } : undefined}
      className={cn("relative flex h-full flex-col bg-app", inPlace ? "min-w-0 flex-1" : beside
        ? "shrink-0 border-s-[0.5px] border-edge md:animate-panel-beside-in motion-reduce:animate-none"
        : "w-[min(48vw,640px)] min-w-[360px] border-s border-hairline")}>
      {beside && !inPlace && <div
        ref={resize.separatorRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("room.thread.resize")}
        aria-valuemin={PANEL_MIN_WIDTH}
        aria-valuemax={resize.maxWidth}
        aria-valuenow={resize.separatorWidth ?? undefined}
        tabIndex={0}
        onKeyDown={resize.onSeparatorKeyDown}
        onPointerDown={resize.onResizeStart}
        onPointerMove={resize.onResizeMove}
        onPointerUp={resize.onResizeEnd}
        onPointerCancel={resize.onResizeEnd}
        className="absolute inset-y-0 start-0 z-30 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60"
      />}
      {replies ? (
        <TeamHeader end={<button type="button" data-thread-close="" aria-label={t("room.replies.close")} title={t("room.replies.close")} className={ROUND_BUTTON} onClick={close}><X size={16} aria-hidden="true" /></button>}>
          <h2 data-replies-heading="" dir="auto" className="truncate text-[15px] leading-5 text-ink">{(first?.text && postTitle(task?.title, wordsOf({ text: first.text }, first.role === "bot"))) || label}</h2>
        </TeamHeader>
      ) : beside ? (
        <header className="flex shrink-0 items-center gap-2 py-2.5 ps-4 pe-3">
          {inPlace && group && <button type="button" aria-label={t("room.thread.backToFeed", { name: groupDisplayName(group) })} title={t("room.thread.backToFeed", { name: groupDisplayName(group) })}
            data-thread-back="" className="ui-icon-button shrink-0" onClick={close}><ArrowLeft size={16} aria-hidden="true" /></button>}
          {topics && <button ref={topicsRef} type="button" data-thread-topics="" aria-label={t("room.topics")} title={t("room.topics")}
            aria-haspopup="dialog" aria-expanded={topicsOpen} aria-controls={topicsOpen ? "room-topics-drawer" : undefined}
            className="ui-icon-button shrink-0" onClick={() => setTopicsOver(topicsOpen ? null : panel.threadId)}><MessagesSquare size={16} aria-hidden="true" /></button>}
          {!fork && group && groupTask ? <ThreadPanelHeading group={group} task={groupTask} messages={panel.messages} working={Boolean(openedGroup?.working || openedGroup?.busyBotId)} work={work} onClose={close}
            roomShown={!inPlace && roomShown} /> : <div className="min-w-0 flex-1">
            <h2 dir="auto" title={task?.title} className="truncate text-[15px] font-semibold leading-5 text-ink">{task?.title ?? label}</h2>
            <p dir="auto" className="truncate text-[12px] leading-4 text-ink-secondary">{group ? groupDisplayName(group) : bot?.name}</p>
          </div>}
          {!inPlace && <button type="button" aria-label={fork ? t("chat.closeForkPanel") : t("room.thread.close")} title={fork ? t("chat.closeForkPanel") : t("room.thread.close")}
            className="ui-icon-button shrink-0" onClick={close}><X size={16} aria-hidden="true" /></button>}
        </header>
      ) : (
        <div className="flex items-center justify-between border-b border-hairline px-4 py-2 text-sm font-medium text-ink">
          <span className="truncate">{task?.title ?? t("chat.forkPanel")}</span>
          <button type="button" aria-label={t("chat.closeForkPanel")} className="rounded p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            onClick={close}><X size={16} /></button>
        </div>
      )}
      {beside && !fork && work?.delivery && <button type="button" onClick={() => openInboxWork({ threadId: panel.threadId })}
        className="mx-3 mb-2 flex shrink-0 items-center gap-3 rounded-xl bg-inset px-3 py-2 text-start hover:bg-raised">
        <span className="line-clamp-2 min-w-0 flex-1 text-[13px] [overflow-wrap:anywhere]" dir="auto">{work.delivery}</span>
        <span className="shrink-0 text-[13px] font-medium">{t("home.view")}</span>
      </button>}
      <div className="min-h-0 flex-1">
        {panel.loading ? <p className="p-4 text-sm text-ink-secondary">{t("chat.loadingFork")}</p>
          : panel.loadFailed ? <div className="flex items-center gap-3 p-4 text-sm text-ink-secondary">
            <span>{t("chat.forkUnavailable")}</span>
            <button type="button" className="rounded px-2 py-1 text-ink hover:bg-raised"
              onClick={() => dispatch({ type: "openForkPanel", kind: panel.kind, ownerId: panel.ownerId, threadId: panel.threadId, focusComposer: panel.focusComposer, beside: panel.beside })}>
              {t("chat.retry")}
            </button>
          </div>
          : <QuickActionsInMenuContext value={!inPlace}>
            {openedBot ? <ChatView key={panel.threadId} bot={openedBot} inForkPanel />
              : openedGroup ? <GroupView key={panel.threadId} group={openedGroup} inForkPanel bare={beside} />
                : <p className="p-4 text-sm text-ink-secondary">{t("chat.forkUnavailable")}</p>}
          </QuickActionsInMenuContext>}
      </div>
      {topicsOpen && group && <RoomTopicsDrawer group={group} work={works} selected={panel.threadId} trigger={topicsRef} onPick={pickTopic} onClose={closeTopics} />}
    </aside>
  );
}

function restoreFeedFocus(threadId: string) {
  const selector = `[data-feed-thread="${CSS.escape(threadId)}"] [data-feed-replies]`;
  requestAnimationFrame(() => {
    const initial = document.activeElement;
    if (initial !== document.body && !initial?.closest("[data-room-feed-composer]")) return;
    const observer = new MutationObserver(restore);
    const timeout = setTimeout(() => observer.disconnect(), 3000);
    function restore() {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target && document.activeElement === initial) return;
      observer.disconnect();
      clearTimeout(timeout);
      if (document.activeElement === initial) target?.focus();
    }
    observer.observe(document.body, { subtree: true, childList: true });
    restore();
  });
}
