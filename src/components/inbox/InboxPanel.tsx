import {Decisions} from "../workflows/DecisionRow";
import { weeklyResults } from "@/lib/weekly-results";
import { openConversationDialog } from "../conversation-share/conversation-share";
import { moveTab } from "@/lib/tab-list-keys";
import { imeComposing } from "@/lib/send-key";
import { useSharedClock } from "@/lib/shared-clock";
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Inbox, Maximize2, Minimize2, Search, X } from "lucide-react";
import type { InboxRow } from "../../../shared/inbox";
import { cn } from "@/lib/cn";
import { useAdvancedMode } from "@/lib/interface-mode";
import { readInboxWaitingOnly, writeInboxWaitingOnly } from "@/lib/inbox-waiting-only";
import { t } from "@/lib/i18n";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { closeInbox, openInboxWork, markAllInboxRead, readInboxLine, useInboxMarkingAll, useInboxPanel, useInboxView, widenInbox } from "@/state/inbox";
import { sameJson } from "@/state/same-json";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useActiveLocale } from "@/lib/use-active-locale";
import { useTeamPeople } from "@/state/team-people";
import { buildMyWorkQueue, workQueueDepartments } from "@/lib/team-work-queue";
import { InboxActive, inboxAttentionEntries, inboxOpenThread, readNewsThreads, unreadConversations, withUnreadNews } from "./InboxActive";
import { attentionUnpinAction, botFaces } from "../SidebarBotActivity";
import { InboxReading } from "./InboxReading";
import { InboxGroups } from "./InboxGroups";
import { FINISHED_LIMIT, FinishedThreads, finishedThreads } from "./FinishedThreads";
import { TeamWork } from "./TeamWork";
import { useRoomWork, useWorkStatuses } from "../room-feed/use-room-work";
import { PinnedThreads, pinnedThreadRows } from "./PinnedThreads";
import { MyWorkList } from "./MyWorkList";
import { matchesSearch, nextAfter } from "./inbox-answer";
import { forYouCount, groupRows, inboxFixes, listedRows, rowsIn, type QuickAction } from "./inbox-view";
import { InboxRowItem } from "./InboxRow";
import { useInboxActions, useInboxJump } from "./use-inbox-actions";
import { useInboxHold } from "./use-inbox-hold";
import { roundButtonCls } from "../bot-panel/rows";
import { useCaptionChrome } from "../DesktopCapabilities";
import { matchesThreadFilter, threadFilterOn, threadOwners, type ThreadFilter } from "./thread-filter";
import { ThreadFilterBar } from "./ThreadFilterBar";

/** Simple's panel on a desktop keeps search and the filters back until a list is longer than this. */
const FILTERS_ABOVE_ROWS = 8;
const EARLIER_ID = "inbox-earlier";

/** `overlay`: over another side panel's edge instead of beside it, in a window too narrow for both. */
export const InboxPanel = memo(function InboxPanel({ overlay = false }: { overlay?: boolean }) {
  const { dragProps } = useCaptionChrome();
  const view = useInboxView();
  const dispatch = useStoreDispatch();
  useActiveLocale();
  const panel = useInboxPanel();
  const markingAll = useInboxMarkingAll();
  const phone = useMediaQuery(PHONE_LAYOUT);
  const simple = !useAdvancedMode(), simpleDesk = simple && !phone;
  const { run, openInChat } = useInboxActions(view), jump = useInboxJump();
  const now = useSharedClock(30_000);
  const [query, setQuery] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [waitingOnly, setWaitingOnly] = useState(readInboxWaitingOnly);
  const [earlier, setEarlier] = useState(false);
  const [filter, setFilter] = useState<ThreadFilter>({});
  const [queueTab, setQueueTab] = useState<"all" | "my-work">("all");
  const [myWorkDept, setMyWorkDept] = useState("all");
  const toggleWaitingOnly = () => {
    const next = !waitingOnly;
    setWaitingOnly(next);
    writeInboxWaitingOnly(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.stopPropagation();
    if (imeComposing(event.nativeEvent)) return;
    event.preventDefault();
    if (panel.reading) readInboxLine(null);
    else if (query) setQuery("");
    else closeInbox();
  };
  const reading = panel.reading ? view?.rows.find((row) => row.id === panel.reading) : undefined;
  const openThread = useStoreSelector((state) => inboxOpenThread(state), sameJson);
  const { held, marked, pick, undo } = useInboxHold(view, panel.reading, openThread?.threadId ?? null);
  /** An ask waits for an answer here and a message waits for a reply, so those open in the panel; finished work opens
   * the conversation it came from, at the message it is about. */
  const open = (row: InboxRow) => {
    pick(row);
    if (row.tab === "needs-you" || row.replies) { readInboxLine(row.id); return; }
    openInChat(row);
  };
  const act = (row: InboxRow, action: QuickAction) => {
    if (action === "open") pick(row);
    run(row, action);
  };
  // Finished work the person has read leaves the list for the Done line at the foot; its conversation moves to Finished.
  const listed = listedRows(view, held);
  const shown = waitingOnly ? listed.filter((row) => row.tab === "needs-you") : listed;
  const groups = groupRows(shown.filter((row) => matchesSearch(row, query)));
  const rows = [...groups["for-you"], ...groups.activity];
  const done = rowsIn(view, "done").filter((row) => row.id !== held && matchesSearch(row, query)).sort((a, b) => b.at - a.at);
  const ids = rows.map((row) => row.id);
  const at = reading ? ids.indexOf(reading.id) : -1;

  const order = useRef<string[]>([]);
  if (at >= 0) order.current = ids;
  const waited = useRef<string | null>(null);
  useEffect(() => {
    if (!reading) { waited.current = null; return; }
    if (reading.tab !== "done") { waited.current = reading.id; return; }
    if (waited.current !== reading.id) return;
    waited.current = null;
    const next = nextAfter(order.current.filter((id) => id === reading.id || ids.includes(id)), reading.id);
    const row = next ? view?.rows.find((one) => one.id === next) : undefined;
    if (row) pick(row);
    readInboxLine(row ? row.id : null);
  }, [reading, ids, view, pick]);

  const step = (by: -1 | 1) => {
    const row = rows[at + by];
    if (row) open(row);
  };
  const faces = useStoreSelector((state) => botFaces(state.bots), sameJson);
  const botNames = useStoreSelector((state) => state.bots.map(({ id, name }) => ({ id, name })), sameJson);
  const [attempt, setAttempt] = useState(0);
  const board = useRoomWork("*", attempt);
  const work = useWorkStatuses(board, botNames);
  const pinnedRows = useStoreSelector((state) => pinnedThreadRows(state.bots, state.groups, state.pendingQueued), sameJson);
  const pinnedThreads = useMemo(() => new Set(pinnedRows.map((row) => row.task.threadId)), [pinnedRows]);
  // The filter picks from every finished conversation before the list keeps its newest ten.
  const threads = useStoreSelector((state) => {
    const entries = inboxAttentionEntries(state, view);
    const active = entries.filter((entry) => !pinnedThreads.has(entry.task.threadId));
    const { bots, groups } = withUnreadNews(state, view);
    const finished = finishedThreads(bots, groups, state.pendingQueued, Infinity, readNewsThreads(view), pinnedThreads);
    const finishedRows = finished.filter((row) => matchesThreadFilter(row, filter)).slice(0, FINISHED_LIMIT);
    return {
      owners: threadOwners([...active, ...finished], filter.owner), finishedRows, count: active.length + finished.length, unread: unreadConversations(entries, view),
      any: finishedRows.length > 0 || active.some((entry) => matchesThreadFilter(entry, filter)),
    };
  }, sameJson);
  const team = useTeamPeople();
  const viewer = useMemo(() => team?.people.find((person) => person.you) ?? null, [team]);
  const mentions = useMemo(() => team && view ? new Set(view.rows.flatMap(row =>
    row.unread && row.tab !== "done" && row.reason === "mentioned" && row.origin ? [row.origin.threadId] : [])) : undefined, [team, view]);
  const myWorkAll = useStoreSelector(
    (state) => buildMyWorkQueue({ bots: state.bots, groups: state.groups, pendingQueued: state.pendingQueued, viewer, mentions, work }),
    sameJson,
  );
  const myWork = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return myWorkAll;
    return myWorkAll.filter((item) =>
      item.title.toLowerCase().includes(needle)
      || item.ownerLabel.toLowerCase().includes(needle)
      || (item.department?.toLowerCase().includes(needle) ?? false)
      || (item.preview?.toLowerCase().includes(needle) ?? false),
    );
  }, [myWorkAll, query]);
  const myWorkDepartments = useMemo(() => workQueueDepartments(myWorkAll), [myWorkAll]);
  const activeMyWorkDept = myWorkDept === "all" || myWorkDepartments.includes(myWorkDept) ? myWorkDept : "all";
  const teamWork = team ? panel.teamWork : undefined;
  const showMyWorkTabs = Boolean(team) || myWorkAll.length > 0;
  const queue = teamWork ? "team" : queueTab;
  const choose = (tab: "all" | "my-work" | "team") => {
    if (tab === "team") { if (!teamWork) openInboxWork(); return; }
    if (teamWork) readInboxLine(null);
    setQueueTab(tab);
  };
  const fixes = inboxFixes(team?.needsYou, view).length;
  const count = forYouCount(view) + fixes;
  const tabs = !reading && showMyWorkTabs;
  const tabCount = (value: number, which: string) => value > 0 && <span data-inbox-view-count={which} className="tabular-nums text-ink-tertiary">{value}</span>;
  const onlyWork = !count && !threads.unread && myWorkAll.length > 0;
  const headline = <h2 className="text-[24px] font-medium leading-7 text-ink">{tabs && queueTab === "my-work" ? t("inbox.myWork.tab") : onlyWork ? t("inbox.panel.title") : count === 0 ? threads.unread === 0 ? t("inbox.headline.none") : threads.unread === 1 ? t("inbox.headline.unreadOne") : t("inbox.headline.unreadMany", { count: threads.unread }) : count === 1 ? t("inbox.headline.one") : t("inbox.headline.many", { count })}</h2>;
  const searching = Boolean(query.trim());
  const week = weeklyResults(view?.rows ?? [], now);
  const reports = t("updates.recapCount", { count: week.reports });
  const previewWeek = () => openConversationDialog({
    kind: "result", messageId: "weekly-recap",
    text: [t("updates.recap"), reports, week.bots ? t("updates.recapBots", { count: week.bots }) : ""].filter(Boolean).join("\n"),
  });
  const summary = !waitingOnly && !searching && week.reports > 0 && (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 text-[13px]">
      <span className="text-ink-secondary">{week.unread ? t("updates.recapUnread", { count: week.unread }) : reports}</span>
      <button type="button" className="ui-button ui-button-ghost" onClick={previewWeek}>{t("updates.recapOpen")}</button>
    </div>
  );
  const hint = <p className="mt-1 text-[13px] leading-[18px] text-ink-secondary">{t(onlyWork ? "inbox.myWork.hint" : count ? "inbox.headline.hint" : threads.unread ? "inbox.headline.unreadHint" : "inbox.headline.noneHint")}</p>;
  const headlineLeads = simpleDesk && !reading && !teamWork;
  const markAll = (className?: string) => !waitingOnly && view?.rows.some((row) => row.unread) && (
    <button type="button" data-inbox-mark-all onClick={markAllInboxRead} disabled={markingAll}
      className={cn("shrink-0 whitespace-nowrap text-[12px] text-accent hover:underline disabled:opacity-50 disabled:hover:no-underline", className)}>
      {t("inbox.markAllRead")}
    </button>
  );
  const search = (className: string) => (
    <label className={cn("flex h-8 items-center gap-2 rounded-lg bg-ink/[0.045] px-2.5 ring-[0.5px] ring-ink/[0.12] focus-within:ring-focus", className)}>
      <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
      <input type="search" dir="auto" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("inbox.search")} aria-label={t("inbox.search")}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary" />
    </label>
  );
  const waitingPill = (
    <button type="button" data-inbox-waiting-only aria-pressed={waitingOnly} onClick={toggleWaitingOnly}
      className={cn("shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] transition-colors",
        waitingOnly ? "bg-ink/[0.12] font-medium text-ink" : "text-ink-secondary hover:bg-raised hover:text-ink")}>
      {t("inbox.waitingOnly")}
    </button>
  );
  const waitingEmpty = waitingOnly && shown.length === 0 && listed.length > 0 && !searching && fixes === 0 && (
    <div data-inbox-waiting-empty className="mx-auto flex max-w-[16rem] flex-col items-center px-4 py-10 text-center">
      <Inbox size={22} aria-hidden="true" className="text-ink-tertiary" />
      <p className="mt-3 text-[14px] font-medium text-ink">{t("inbox.waitingOnly.empty")}</p>
      <button type="button" onClick={toggleWaitingOnly} className="mt-1 text-[12px] text-accent hover:underline">{t("inbox.waitingOnly.showAll")}</button>
    </div>
  );
  const filterEmpty = !searching && threadFilterOn(filter) && !threads.any && (
    <div data-inbox-filter-empty className="flex flex-col items-center gap-1 px-4 py-6 text-center">
      <p className="text-[13px] text-ink-secondary">{t("inbox.filter.noMatch")}</p>
      <button type="button" onClick={() => setFilter({})} className="text-[12px] text-accent hover:underline">{t("inbox.filter.clear")}</button>
    </div>
  );
  const doneLines = (className: string) => done.length > 0 && (
    <section data-inbox-done className={className}>
      <button type="button" data-inbox-done-toggle aria-expanded={showDone} onClick={() => setShowDone(!showDone)}
        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] text-ink-tertiary hover:bg-raised/70 hover:text-ink-secondary">
        <Check size={13} aria-hidden="true" className="shrink-0" />
        <span className="font-medium">{t("common.done")}</span>
        <span className="tabular-nums">{done.length}</span>
      </button>
      {showDone && done.map((row) => <InboxRowItem key={row.id} row={row} now={now} onOpen={open} onAction={act} />)}
    </section>
  );
  const hasEarlier = pinnedRows.length > 0 || threads.finishedRows.length > 0 || done.length > 0 || threadFilterOn(filter);
  const toggleEarlier = () => { if (earlier) setFilter({}); setEarlier(!earlier); };
  const body = (
    <>
      <div {...dragProps} className={headlineLeads ? "flex shrink-0 items-center gap-2 px-4 pt-4" : "flex h-[50px] shrink-0 items-start gap-2.5 px-[13px] pt-[13px]"}>
        {headlineLeads ? <div data-inbox-headline className="min-w-0 flex-1">{headline}</div> : (
          <div data-inbox-tab-chip className="flex h-[34px] min-w-0 flex-1 items-center gap-2 ps-1 text-[14px]">
            <Inbox size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
            <span className="min-w-0 truncate font-medium text-ink">{t("inbox.panel.title")}</span>
            {count > 0 && !tabs && <span data-inbox-tab-count className="shrink-0 tabular-nums text-ink-tertiary">{count}</span>}
          </div>
        )}
        {!headlineLeads && !teamWork && markAll("mt-[9px]")}
        {!phone && (
          <button type="button" onClick={() => widenInbox(!panel.wide)} aria-pressed={Boolean(panel.wide)} aria-label={t(panel.wide ? "inbox.action.narrow" : "inbox.action.widen")}
            title={t(panel.wide ? "inbox.action.narrow" : "inbox.action.widen")} className={roundButtonCls}>
            {panel.wide ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>
        )}
        <button type="button" onClick={closeInbox} aria-label={t("inbox.action.closePanel")} title={t("inbox.action.closePanel")} className={roundButtonCls}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {tabs && (
        <div role="tablist" onKeyDown={moveTab} aria-label={t("inbox.myWork.views")} className={cn(simpleDesk ? "mx-4 mt-3" : "mx-[13px] mb-1.5", "flex shrink-0 rounded-lg border border-hairline/40 bg-inset/60 p-0.5")}>
          {(["all", "my-work", "team"] as const).map(tab => tab === "team" && !team ? null :
            <button key={tab} type="button" role="tab" aria-selected={queue === tab} tabIndex={queue === tab ? 0 : -1} data-inbox-view-tab={tab}
              onClick={() => choose(tab)}
              className={cn("flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] font-medium transition-colors duration-[120ms] motion-reduce:transition-none max-md:min-h-10",
                queue === tab ? "bg-panel text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}>
              <span className="truncate">{t(tab === "all" ? "inbox.myWork.allTab" : tab === "my-work" ? "inbox.myWork.tab" : "inbox.team")}</span>
              {tab !== "team" && tabCount(tab === "all" ? count : myWorkAll.length, tab)}
            </button>)}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {reading && view ? (
          <InboxReading view={view} row={reading} now={now} position={at >= 0 ? { index: at, count: rows.length } : null} onStep={step} />
        ) : teamWork ? (
          <TeamWork key={teamWork.id} view={teamWork} work={board} retry={() => setAttempt(value => value + 1)} />
        ) : queueTab === "my-work" && showMyWorkTabs ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {(searching || myWorkAll.length > (simpleDesk ? FILTERS_ABOVE_ROWS : 0)) && search(simpleDesk ? "mx-4 my-2" : "mx-[13px] my-2")}
            <MyWorkList
              items={myWork}
              faces={faces}
              now={now}
              current={openThread}
              departments={myWorkDepartments}
              departmentFilter={activeMyWorkDept}
              onDepartmentChange={setMyWorkDept}
              onOpen={entry => {
                const threadId = entry.task.threadId;
                if (team && board.byThread.get(threadId)?.handoff) openInboxWork({ threadId, fromMyWork: true });
                else jump(entry);
              }}
            />
          </div>
        ) : simpleDesk ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
            {!searching && <Decisions/>}
            {hint}{summary}
            {(listed.length > 0 || waitingOnly) && <div className="mt-2 flex items-center">{waitingPill}</div>}
            <div data-inbox-list className="mt-3 flex flex-col gap-2 empty:hidden">
              {(shown.length > FILTERS_ABOVE_ROWS || searching) && search("")}
              {waitingEmpty}
              {rows.length === 0 && searching && (waitingOnly || done.length === 0) && <p role="status" className="py-6 text-center text-[13px] text-ink-secondary">{t("inbox.noMatch")}</p>}
              <InboxGroups groups={{ ...groups, activity: [] }} now={now} current={held} onOpen={open} onAction={act} moreForYou className="" />
              {!searching && <InboxActive view={view} current={openThread} exclude={pinnedThreads} faces={faces} filter={filter} work={work} conversations={!waitingOnly} pin={false} className="" />}
              <InboxGroups groups={{ ...groups, "for-you": [] }} now={now} current={held} onOpen={open} onAction={act} moreForYou className="" />
              {((!waitingOnly && hasEarlier && !searching) || markAll()) && (
                <div className="flex items-center gap-3">
                  {!waitingOnly && hasEarlier && !searching && (
                    <button type="button" data-inbox-earlier-toggle aria-expanded={earlier} aria-controls={earlier ? EARLIER_ID : undefined} onClick={toggleEarlier}
                      className="-ms-2 flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-ink-tertiary transition-colors duration-[120ms] hover:bg-ink/[0.06] hover:text-ink-secondary motion-reduce:transition-none">
                      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0", earlier ? "rotate-90" : "rtl:-scale-x-100")} />
                      {t(earlier ? "inbox.earlier.hide" : "inbox.earlier.show")}
                    </button>
                  )}
                  {markAll("ms-auto")}
                </div>
              )}
              {!waitingOnly && earlier && hasEarlier && !searching && (
                <div id={EARLIER_ID} data-inbox-earlier className="flex flex-col gap-2">
                  {(threads.count > FILTERS_ABOVE_ROWS || threadFilterOn(filter)) && <ThreadFilterBar owners={threads.owners} filter={filter} onChange={setFilter} className="" />}
                  {filterEmpty}
                  <PinnedThreads rows={pinnedRows} faces={faces} now={now} current={openThread} onOpen={jump} onUnpin={(row) => dispatch(attentionUnpinAction(row))} className="" />
                  <FinishedThreads rows={threads.finishedRows} faces={faces} now={now} current={openThread} onOpen={jump} work={work} className="" />
                  {doneLines("")}
                </div>
              )}
              {!waitingOnly && searching && doneLines("")}
            </div>
          </div>
        ) : (
          <>
            <div className="flex shrink-0 items-center px-[13px] pt-2">{waitingPill}</div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {!searching && <Decisions/>}
              <div data-inbox-headline className="px-4 pb-2 pt-1">{headline}{hint}{summary}</div>
              {/* The conversations each bot and room pinned, at the top of the list. */}
              {!searching && !waitingOnly && <PinnedThreads rows={pinnedRows} faces={faces} now={now} current={openThread} onOpen={jump} onUnpin={(row) => dispatch(attentionUnpinAction(row))} />}
              {(shown.length > 0 || searching) && search("mx-[13px] my-2.5")}
              <div data-inbox-list className="px-1.5 pb-1.5">
                {rows.length === 0
                  ? waitingEmpty || (searching && (waitingOnly || done.length === 0) && <p role="status" className="px-4 py-8 text-center text-[13px] text-ink-secondary">{t("inbox.noMatch")}</p>)
                  : <InboxGroups groups={groups} now={now} current={held} onOpen={open} onAction={act} moreForYou={fixes > 0} />}
              </div>
              {!searching && !waitingOnly && threads.owners.length > 0 && <ThreadFilterBar owners={threads.owners} filter={filter} onChange={setFilter} />}
              {!waitingOnly && filterEmpty}
              {!searching && <InboxActive view={view} current={openThread} exclude={pinnedThreads} faces={faces} filter={filter} work={work} conversations={!waitingOnly} />}
              {/* The finished, already-read conversations. */}
              {!searching && !waitingOnly && <FinishedThreads rows={threads.finishedRows} faces={faces} now={now} current={openThread} onOpen={jump} work={work} />}
              {!waitingOnly && doneLines("px-1.5 pb-1.5")}
            </div>
          </>
        )}
        {marked && !teamWork && (
          <p role="status" data-inbox-marked className="flex shrink-0 items-center justify-center gap-1.5 border-t border-hairline/40 px-3 py-2 text-[12px] text-ink-tertiary">
            {t("inbox.markedRead")}<span aria-hidden="true">·</span>
            <button type="button" data-inbox-undo onClick={undo} className="font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">{t("common.undo")}</button>
          </p>
        )}
      </div>
    </>
  );
  if (phone) {
    return createPortal(
      <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/40" onMouseDown={(event) => { if (event.target === event.currentTarget) closeInbox(); }}>
        <section role="dialog" aria-modal="true" aria-label={t("inbox.panel.title")} data-inbox-panel="sheet" onKeyDown={onKeyDown}
          className="animate-pop-in motion-reduce:animate-none flex max-h-[85dvh] min-h-[50dvh] flex-col overflow-hidden rounded-t-2xl border-t border-hairline/50 bg-panel pb-[env(safe-area-inset-bottom)]">
          {body}
        </section>
      </div>,
      document.body,
    );
  }
  return (
    <aside aria-label={t("inbox.panel.title")} data-inbox-panel="side" data-inbox-overlay={overlay ? "" : undefined} data-look="inbox" data-wide={panel.wide ? "" : undefined} onKeyDown={onKeyDown}
      className={cn("animate-panel-in motion-reduce:animate-none flex h-full max-w-full shrink-0 flex-col max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30", overlay && "absolute inset-y-0 right-0 z-30 shadow-2xl",
        simple ? "border-l-[0.5px] border-ink/[0.06] bg-app" : "border-l border-hairline/40 bg-panel",
        panel.wide ? "w-[min(640px,60vw)]" : simple ? "w-[320px]" : "w-[380px]")}>
      {body}
    </aside>
  );
});
