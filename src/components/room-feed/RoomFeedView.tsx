import { groupDisplayName } from "@/lib/group-name";
import type { RoomReadBody } from "../../../shared/room-threads";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { t } from "@/lib/i18n";
import { catchUpOldMarks, openFeedThread } from "@/lib/room-feed";
import { closeRoomPanel, simpleRoomHeader } from "@/lib/room-panel";
import { foldClosedRuns, unfoldStep } from "@/lib/room-thread-close";
import { useComposerDockPad } from "@/lib/composer-dock";
import { api, type Bot, type Group } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ChatErrorBanner, ChatNotice } from "../ChatErrorBanner";
import { ChatBackdrop, GlassBar, GlassScrollFrame } from "../GlassScrollFrame";
import { ManageMembersPanel } from "../ManageMembersPanel";
import { RoomBulletin } from "../RoomBulletin";
import { RoomPlan } from "../RoomPlan";
import { RoomChiefAbsent } from "../RoomChiefAbsent";
import { RoomHeader } from "../RoomHeader";
import { RoomHoldsBanner } from "../RoomHoldsBanner";
import { RoomWorkingFolder } from "../RoomWorkingFolder";
import { roomThreadRowActions } from "../SidebarGroupThreadList";
import { isArchived, useRelativeNow } from "../SidebarThreadRow";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { FeedComposer } from "./FeedComposer";
import { useHiddenMark } from "./unread-offscreen";
import { useSeenRows } from "./use-seen-rows";
import { RoomFeedRow, type FeedRowActions, type FeedRowData } from "./RoomFeedRow";
import { feedRow, foldsAway, sameFeedBots } from "./feed-rows";
import { useFeedWindow } from "./use-feed-window";
import { useRoomThreads } from "./use-room-threads";
import { useRoomWork, useWorkStatuses } from "./use-room-work";
import { useSpeakerViewer } from "@/lib/cloud-guest";
import { useTeamShell } from "@/lib/team-shell";
import { localDay } from "@/lib/transcript-derivations";
import { useTeamPeople } from "@/state/team-people";
import { ConfirmDialog } from "../ConfirmDialog";
import { DaySeparator } from "../DaySeparator";
import { groupBots, groupIntro } from "../team/group-intro";
import { GroupNews } from "../team/GroupNews";
import { GroupHeader } from "../team/PeopleHeader";
import { feedLines, TeamFeedRow } from "../team/TeamFeedRow";
import { TEAM_REST_PX } from "../team/TeamLine";
import { workHolder } from "../team/work";

/** How near the foot the feed counts as being read there, so a new thread keeps it at the foot. */
const FOOT_PX = 48;
/** Only the person scrolling takes the feed off its foot; a row opening beside it or a window resize never does. */
const INTENT_MS = 1_000;

/** A room as one feed of its threads, oldest at the top and the newest last, nearest the composer, where a line starts a
 * new thread. A row opens its thread beside the feed; the room's current thread, which is everyone's, never moves. */
export function RoomFeedView({ group }: { group: Group }) {
  const dispatch = useStoreDispatch();
  const store = useStoreRef();
  const bots = useStoreSelector((state) => state.bots, sameFeedBots);
  const you = useStoreSelector((state) => state.config?.profile?.name?.trim()) || t("room.feed.you");
  const yourPicture = useStoreSelector((state) => state.config?.profile?.avatarUrl) || undefined;
  const error = useStoreSelector((state) => state.error);
  const notice = useStoreSelector((state) => state.notice);
  const openThread = useStoreSelector((state) => (state.forkPanel?.kind === "group" && state.forkPanel.ownerId === group.id ? state.forkPanel.threadId : null));
  const advanced = useAdvancedMode(), shell = useTeamShell(), viewer = useSpeakerViewer(), admin = useTeamPeople()?.admin === true;
  useEffect(() => { if (shell && openThread) closeRoomPanel(); }, [shell, openThread]);
  const [deleting, setDeleting] = useState<string | null>(null);
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const simpleHeader = simpleRoomHeader({ advanced, remoteClient, group });
  const members = useMemo(() => group.memberIds.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot)), [group.memberIds, bots]);
  const [membersOpen, setMembersOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const membersTriggerRef = useRef<HTMLButtonElement>(null);
  const closeMembers = useCallback(() => setMembersOpen(false), []);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(composerDockRef);
  const now = useRelativeNow();
  const hasArchived = (group.tasks ?? []).some(isArchived);
  const deletable = (group.tasks?.length ?? 1) > 1;
  const [showArchived, setShowArchived] = useState(false);
  const { threads, failed, retry } = useRoomThreads(group, showArchived && hasArchived, shell);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const hasPinned = threads?.some(({ task }) => task.pinned === true);
  const showPinned = pinnedOnly && hasPinned;
  useEffect(() => {
    if (hasPinned === false) setPinnedOnly(false);
  }, [hasPinned]);
  const roomWork = useRoomWork(group.id), work = useWorkStatuses(roomWork, bots);
  const teamName = useStoreSelector((state) => state.config?.team?.name), team = teamName !== undefined;
  const actions = useMemo<FeedRowActions>(() => {
    const room = roomThreadRowActions(group.id, dispatch);
    const leave = (threadId: string) => { if (store.state().forkPanel?.threadId === threadId) dispatch({ type: "closeForkPanel" }); };
    return {
      ...room,
      onMarkUnread: (threadId) => {
        leave(threadId);
        void api(`/api/groups/${group.id}/read`, { method: "POST", body: JSON.stringify({ threadId, unread: true } satisfies RoomReadBody) })
          .catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }));
      },
      onDelete: (task) => { leave(task.threadId); room.onDelete(task); },
      onArchive: (task, archivedAt) => { if (archivedAt !== null) leave(task.threadId); room.onArchive(task, archivedAt); },
      deletable,
    };
  }, [group.id, dispatch, store, deletable]);
  // Unread marks older than the feed are read once, the first time the room shows as its feed on this device.
  const since = useStoreSelector((state) => state.config?.features?.roomFeedSince);
  useEffect(() => {
    void catchUpOldMarks(store.state().groups.find((candidate) => candidate.id === group.id) ?? group, since,
      (patched) => dispatch({ type: "groupPatched", group: patched }));
    // Once per room shown, not on every change of its threads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.id, since]);
  const [pending, setPending] = useState<{ text: string; at: number; threadId: string | null } | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());

  const rows = useMemo(() => {
    if (!threads) return null;
    const visible = showPinned ? threads.filter(({ task }) => task.pinned === true) : threads;
    const listed = visible.map((thread) => {
      const row = feedRow(group, thread, bots, work.get(thread.task.threadId)), item = shell ? roomWork.byThread.get(row.threadId) : undefined;
      return item && item.state !== "cancelled" ? { ...row, workFor: workHolder(item, { you: roomWork.you, bot: (id) => bots.find((bot) => bot.id === id)?.name }) } : row;
    });
    if (showPinned || !pending || (pending.threadId && listed.some((row) => row.threadId === pending.threadId))) return listed;
    return [...listed, { threadId: pending.threadId ?? "", speaker: { person: {} }, text: pending.text, at: pending.at, replies: 0, lastReplyAt: null,
      repliers: [], mark: null, working: false, workingBotId: null } satisfies FeedRowData];
  }, [threads, showPinned, pending, group, bots, work, roomWork, shell]);
  const lines = useMemo(() => (shell && rows ? feedLines(rows, viewer, bots) : []), [shell, rows, viewer, bots]);
  const calmActions = useMemo(() => ({ onMarkUnread: actions.onMarkUnread, onDelete: (task: { threadId: string }) => setDeleting(task.threadId) }), [actions]);
  const feed = useMemo(() => rows && foldClosedRuns(rows, (row) => !shell && foldsAway(row, openThread), unfolded), [shell, rows, openThread, unfolded]);
  const unfold = useCallback((threadIds: readonly string[]) => {
    // The fold stays where the person pressed it, and what it shows opens under it.
    atFoot.current = false;
    setUnfolded((shown) => new Set([...shown, ...unfoldStep({ threadIds })]));
  }, []);

  const waiting = useCallback((text: string | null) => {
    if (text !== null) setPinnedOnly(false);
    setPending(text === null ? null : { text, at: Date.now(), threadId: null });
    atFoot.current = true;
  }, []);
  const started = useCallback((threadId: string) => {
    setPinnedOnly(false);
    setPending((current) => current && { ...current, threadId });
  }, []);
  const open = useCallback((threadId: string) => { if (threadId) dispatch(openFeedThread(group.id, threadId, true)); }, [dispatch, group.id]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const atFoot = useRef(true);
  const scrolledAt = useRef(0);
  const moved = useCallback(() => { scrolledAt.current = Date.now(); }, []);
  const leaveFoot = useCallback(() => { atFoot.current = false; }, []);
  const { items, extend, markedEarlier, drawMarked } = useFeedWindow(feed, showPinned ? "pinned" : "all", scrollRef);
  const hidden = useHiddenMark(scrollRef, { changed: rows, bottomInset: composerDock.height, beforeJump: leaveFoot, drawEarlier: markedEarlier ? drawMarked : undefined });
  const unopened = useMemo(() => rows?.filter((row) => row.threadId !== openThread) ?? null, [rows, openThread]);
  const patched = useCallback((read: Partial<Group> & { id: string }) => dispatch({ type: "groupPatched", group: read }), [dispatch]);
  const look = useSeenRows(scrollRef, { groupId: group.id, rows: unopened, bottomInset: composerDock.height, enabled: shell, onGroup: patched });
  useLayoutEffect(() => {
    const scroller = scrollRef.current, content = contentRef.current;
    if (!scroller || !content) return;
    const keep = () => {
      if (atFoot.current) scroller.scrollTop = scroller.scrollHeight;
      extend();
    };
    keep();
    const sizes = new ResizeObserver(keep);
    sizes.observe(content, { box: "border-box" });
    sizes.observe(scroller);
    return () => sizes.disconnect();
  }, [group.id, extend]);

  const undrawn = rows && items ? rows.length - items.length : 0;

  return (
    <main data-look="chat" data-team-chat={shell ? "" : undefined} data-with-people={shell ? "" : undefined} data-room-feed={group.id} data-feed-area="" className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <ChatBackdrop />
      {membersOpen && !remoteClient && <ManageMembersPanel group={group} onClose={closeMembers} triggerRef={membersTriggerRef} />}
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
        <GlassBar edge="top" fade={!advanced && !remoteClient} data-chathead-float={shell ? "" : undefined} className="z-[25]">
          {shell ? <GroupHeader group={group} /> : <RoomHeader group={group} members={members} simple={simpleHeader} remoteClient={remoteClient} feed
            findOpen={false} onToggleFind={() => {}} onToggleFolder={() => setFolderOpen((shown) => !shown)} onOpenMembers={() => setMembersOpen(true)}
            membersTriggerRef={membersTriggerRef} />}
          {!shell && hasPinned && (
            <div className="chat-column flex w-full px-4 pb-1">
              <button type="button" data-feed-pinned-toggle="" aria-pressed={pinnedOnly} onClick={() => setPinnedOnly((shown) => !shown)}
                className="inline-flex h-7 touch:h-10 items-center rounded-full px-3 text-[13px] font-medium text-ink-secondary hover:bg-ink/[0.06] aria-pressed:bg-ink/[0.12] aria-pressed:text-ink">
                {t("sidebar.section.pinned")}
              </button>
            </div>
          )}
          {!(shell && openThread) && <ChatErrorBanner message={error} team={shell} onDismiss={() => dispatch({ type: "error", message: null })} />}
          {!(shell && openThread) && <ChatNotice notice={notice} threadId={group.threadId} />}
          {!remoteClient && !simpleHeader && <RoomChiefAbsent group={group} />}
          <RoomHoldsBanner group={group} members={members} />
          {!simpleHeader && <RoomBulletin group={group} remoteClient={remoteClient} />}
          {!simpleHeader && !group.dm && <RoomPlan group={group} />}
          {folderOpen && <div className="w-full px-5"><div className="mb-1"><RoomWorkingFolder group={group} /></div></div>}
        </GlassBar>
        <div ref={scrollRef} data-feed-fade={shell ? undefined : ""} data-top-fade={shell ? "" : undefined} {...composerDock.cut()} className="glass-scroller h-full overflow-x-hidden overflow-y-auto px-4 [overflow-anchor:none]"
          onWheel={moved} onTouchMove={moved} onKeyDown={moved} onPointerDown={moved}
          onScroll={(event) => {
            const el = event.currentTarget, foot = el.scrollHeight - el.scrollTop - el.clientHeight < FOOT_PX;
            if (foot || Date.now() - scrolledAt.current < INTENT_MS) atFoot.current = foot;
            extend();
            hidden.measure();
            look();
          }}>
          <div ref={contentRef} className="glass-scroller-content chat-column flex min-h-full w-full flex-col" style={{ paddingBottom: shell ? `calc(${composerDock.pad} + ${TEAM_REST_PX}px)` : composerDock.pad }}>
            {!shell && hasArchived && rows !== null && <button type="button" data-feed-archived-toggle="" aria-pressed={showArchived} onClick={() => setShowArchived((shown) => !shown)}
              className="mt-2 inline-flex h-7 items-center self-center rounded-md px-2 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">
              {showArchived ? t("room.feed.hideArchived") : t("room.feed.showArchived")}
            </button>}
            {shell && failed ? (
              <p role="alert" className="px-3 text-[14px] leading-5 text-ink-tertiary">{t("room.feed.notLoaded")} <button type="button" className="rounded-md text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus" onClick={retry}>{t("common.tryAgain")}</button></p>
            ) : shell && rows ? (rows.length === 0
              ? <p data-group-intro="" className="px-3 text-[14px] leading-5 text-ink-tertiary">{groupIntro(group, groupBots(group, members), teamName ?? "")}</p>
              : <ol aria-label={t("room.aria", { name: groupDisplayName(group) })} className="flex flex-col gap-5">
                {rows.slice(undrawn).map((row, at) => {
                  const { voice, opens, stamped, join } = lines[undrawn + at]!;
                  return <Fragment key={row.threadId || "pending"}>
                    {stamped && <li><DaySeparator at={row.at} today={localDay(now)} simple /></li>}
                    <TeamFeedRow row={row} voice={voice} opens={opens} joinAbove={join.above} joinBelow={join.below} bots={bots} viewer={viewer} now={now} open={row.threadId !== "" && row.threadId === openThread} onOpen={open} actions={calmActions} mayDelete={admin} />
                  </Fragment>;
                })}
              </ol>
            ) : rows === null || items === null ? (
              failed && (
                <p role="alert" className="mt-auto flex items-center justify-center gap-2 py-6 text-[13px] text-ink-secondary">
                  {t("room.feed.loadFailed")}
                  <button type="button" className="ui-button ui-button-sm" onClick={retry}>{t("chat.retry")}</button>
                </p>
              )
            ) : rows.length === 0 ? (
              <div data-feed-empty="" className="my-auto flex flex-col items-center gap-3 px-4 py-6 text-center">
                <h2 className="text-balance text-[28px] font-semibold leading-[34px] tracking-[-0.01em] text-ink">{team ? groupDisplayName(group) : t("room.feed.emptyTitle")}</h2>
                <p className="text-pretty text-[14px] text-ink-secondary">{t(!team ? "room.feed.empty" : !group.memberIds.length ? "room.feed.people" : group.defaultResponder?.kind === "mentions" ? "room.feed.mention" : "room.feed.empty")}</p>
                {team && members.length > 0 && <p data-feed-split-hint="" className="text-[13px] leading-[18px] text-ink-tertiary">{t("room.feed.splitHint")}</p>}
              </div>
            ) : (
              <ol aria-label={t("room.feed.aria", { name: groupDisplayName(group) })} className="flex flex-col gap-0.5 py-2">
                {items.map((item) => item.kind === "fold" ? (
                  <li key={`fold:${item.key}`} className="flex">
                    <button type="button" data-feed-fold={item.key} onClick={() => unfold(item.threadIds)}
                      className="ms-12 flex h-8 touch:h-10 items-center rounded-md px-2 text-[13px] font-medium leading-[18px] text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] motion-reduce:transition-none">
                      {item.threadIds.length === 1 ? t("room.feed.closedOne") : t("room.feed.closedMany", { count: item.threadIds.length })}
                    </button>
                  </li>
                ) : (
                  <RoomFeedRow key={item.row.threadId || "pending"} row={item.row} groupId={group.id} bots={bots} you={you} yourPicture={yourPicture} now={now} open={item.row.threadId !== "" && item.row.threadId === openThread}
                    onOpen={open} actions={actions} />
                ))}
              </ol>
            )}
          </div>
        </div>
        {hidden.dir && <JumpToLatestButton up={hidden.dir === "above"} label={t(hidden.dir === "above" ? (shell ? "room.feed.newAbove" : "room.feed.unreadAbove") : shell ? "room.feed.newBelow" : "room.feed.unreadBelow")}
          onClick={hidden.jump} className={shell ? "[[data-room-feed]:has(li_[role=menu])_&]:invisible" : undefined} style={{ bottom: composerDock.height + (shell ? 8 : 0) }} />}
        {shell && <GroupNews rows={rows} viewer={viewer} bots={bots} />}
        <div ref={composerDockRef} className="absolute inset-x-0 bottom-0 z-[2] chat-column-dock">
          <FeedComposer group={group} members={members} onPending={waiting} onStarted={started} />
        </div>
      </GlassScrollFrame>
      <ConfirmDialog open={deleting !== null} title={t("room.feed.deleteTitle")} body={t("room.feed.deleteBody")} confirmLabel={t("common.delete")}
        onCancel={() => setDeleting(null)} onConfirm={() => { if (deleting) actions.onDelete({ threadId: deleting }); setDeleting(null); }} />
    </main>
  );
}
