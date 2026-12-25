import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronLeft, Plus, X } from "lucide-react";

import { useBackLayer } from "@/hooks/use-back-layer";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { useSharedClock } from "@/lib/shared-clock";
import { needsOwner } from "@/lib/team-work";
import { useShowThreads } from "@/lib/thread-preferences";
import { closeInbox, openInboxWork, useInboxPanel } from "@/state/inbox";
import { openThread } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { BoardItem } from "../../../shared/board";
import { sidePanelCls, useSidePanelLeave } from "../bot-panel/side-panel";
import { COLUMN_ROW, FIELD, GROUP_LABEL, PRIMARY_BUTTON, ROUND_BUTTON, STOPPED_LINE } from "./look";
import { TeamHeader } from "./TeamHeader";
import { TeamLimit } from "./TeamLimit";
import { WorkForm, WorkReassign } from "./WorkForm";
import { WorkFacts, WorkItem } from "./WorkItem";
import { WorkRow } from "./WorkRow";
import { workHolder, workLists, type WorkWords } from "./work";
import { useWorkChange } from "./work-actions";
import { readTeamWorkAgain, useTeamWork } from "./work-store";

const SEARCH_FROM = 30;

function WorkList({ lists, words, onOpen }: { lists: ReturnType<typeof workLists>; words: WorkWords; onOpen: (threadId: string) => void }) {
  const [query, setQuery] = useState(""), [finished, setFinished] = useState(false);
  const count = lists.mine.length + lists.open.length + lists.finished.length, needle = query.trim().toLowerCase();
  const found = (items: BoardItem[]) => needle ? items.filter((item) => [item.title, workHolder(item, words), item.createdBy.name].join(" ").toLowerCase().includes(needle)) : items;
  const mine = found(lists.mine), open = found(lists.open), done = found(lists.finished);
  const rows = (items: BoardItem[]) => items.map((item) => <WorkRow key={item.threadId} item={item} facts={<WorkFacts item={item} words={words} />} onOpen={() => onOpen(item.threadId)} />);
  if (!count) return (
    <div data-work-empty="" className="flex flex-col items-center px-6 pt-24 text-center">
      <p className="text-[17px] font-medium leading-6 text-ink">{t("home.empty")}</p>
      <p className="mt-1 text-pretty text-[14px] leading-5 text-ink-tertiary">{t("inbox.work.emptyLine")}</p>
      <button type="button" className={cn(PRIMARY_BUTTON, "mt-5")} onClick={() => openInboxWork({ text: "" })}>{t("home.new")}</button>
    </div>
  );
  return (
    <div className="flex flex-col gap-6">
      {count >= SEARCH_FROM && <input type="search" dir="auto" className={cn(FIELD, "mx-[9px] w-auto touch:text-[16px]")} value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t("home.search")} placeholder={t("home.search")} />}
      {mine.length + open.length > 0 && <TeamLimit className={STOPPED_LINE} onRaise={closeInbox} />}
      {mine.length > 0 && <section aria-label={t("inbox.work.forYou")}><h3 className={cn(GROUP_LABEL, "pb-1")}>{t("inbox.work.forYou")}</h3>{rows(mine)}</section>}
      {open.length > 0 && <section aria-label={t("inbox.work.others")}>{mine.length > 0 && <h3 className={cn(GROUP_LABEL, "pb-1")}>{t("inbox.work.others")}</h3>}{rows(open)}</section>}
      {done.length > 0 && <section>
        <button type="button" data-work-finished="" aria-expanded={finished || Boolean(needle)} onClick={() => setFinished(!finished)} className={cn(COLUMN_ROW, "text-ink-secondary")}>
          <span className="min-w-0 flex-1 truncate">{t("inbox.work.finished", { count: done.length })}</span>
          <ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary", (finished || needle) && "rotate-180")} />
        </button>
        {(finished || needle) && rows(done)}
      </section>}
      {needle && !mine.length && !open.length && !done.length && <p role="status" className="px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("inbox.work.noMatch")}</p>}
    </div>
  );
}

/** The team's work beside the chat: one list, one piece of it, or a new one. `overlay`: over the chat's edge, in a
 * window too narrow for both. */
export function WorkPanel({ overlay = false }: { overlay?: boolean }) {
  const aside = useRef<HTMLElement>(null), scroller = useRef<HTMLDivElement>(null), opener = useRef<Element | null>(null), from = useRef<string | null>(null);
  const view = useInboxPanel().teamWork, work = useTeamWork(), making = useWorkChange();
  const [moving, setMoving] = useState<BoardItem | null>(null);
  const store = useStoreRef(), dispatch = useStoreDispatch(), showThreads = useShowThreads(), now = useSharedClock(60_000);
  const bots = useStoreSelector((state) => state.bots), groups = useStoreSelector((state) => state.groups), beside = useStoreSelector((state) => state.settingsOpen || Boolean(state.forkPanel));
  useSidePanelLeave(aside);

  const words: WorkWords = { you: work.you, bot: (id) => bots.find((bot) => bot.id === id)?.name, items: work.byThread, now };
  const shared = new Set(groups.filter((group) => !group.dm).map((group) => group.id));
  const form = view?.text !== undefined, threadId = form ? undefined : view?.threadId;
  const item = threadId ? work.byThread.get(threadId) : undefined, deep = form || Boolean(threadId);
  const place = `${view?.id ?? 0}:${moving ? "move" : ""}`;

  useEffect(() => { setMoving(null); making.clear(); }, [view?.id]);
  useLayoutEffect(() => { if (!aside.current?.contains(document.activeElement)) opener.current = document.activeElement; }, []);
  useEffect(() => () => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const back = opener.current?.isConnected && opener.current !== document.body ? opener.current : document.querySelector("[data-sidebar-account]")?.closest("button");
    if (back instanceof HTMLElement) back.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (form) return;
    const row = !deep && from.current ? aside.current?.querySelector<HTMLElement>(`[data-work-row="${CSS.escape(from.current)}"]`) : null;
    if (row) { row.focus(); row.scrollIntoView({ block: "nearest" }); } else { aside.current?.focus({ preventScroll: true }); scroller.current?.scrollTo?.({ top: 0 }); }
  }, [place, form, deep]);
  const replaces = useRef(beside);
  useEffect(() => {
    if (!beside) return;
    if (!replaces.current) return closeInbox();
    replaces.current = false;
    dispatch({ type: "toggleSettings", open: false });
    dispatch({ type: "closeForkPanel" });
  }, [beside, dispatch]);

  const open = (id: string) => { from.current = id; openInboxWork({ threadId: id }); };
  const back = () => { if (moving) { making.clear(); setMoving(null); } else openInboxWork(); };
  useBackLayer((deep ? 1 : 0) + (moving ? 1 : 0), back);
  const talk = (one: BoardItem) => { if (openThread(store.dispatch, { botId: one.groupId, threadId: one.threadId }, store.state(), showThreads)) closeInbox(); };
  const onKeyDown = (event: KeyboardEvent) => {
    const elsewhere = event.target instanceof Node && !event.currentTarget.contains(event.target);
    if (event.key !== "Escape" || event.defaultPrevented || elsewhere || imeComposing(event.nativeEvent)) return;
    event.preventDefault(); event.stopPropagation();
    if (deep) back(); else closeInbox();
  };
  const title = t(form ? "home.new" : moving ? (needsOwner(moving) ? "inbox.work.giveOut" : "inbox.work.giveTo") : "inbox.work.title");
  return (
    <aside ref={aside} tabIndex={-1} aria-label={t("inbox.work.title")} data-work-panel="" onKeyDown={onKeyDown}
      className={sidePanelCls(overlay, "team")}>
      <TeamHeader
        start={deep && <button type="button" data-work-back="" onClick={back} aria-label={t("home.back")} title={t("home.back")} className={ROUND_BUTTON}><ChevronLeft size={18} aria-hidden="true" className="-ms-0.5 rtl:-scale-x-100" /></button>}
        end={<>
          {!deep && <button type="button" data-work-new="" onClick={() => openInboxWork({ text: "" })} aria-label={t("home.new")} title={t("home.new")} className={ROUND_BUTTON}><Plus size={18} aria-hidden="true" /></button>}
          <button type="button" onClick={closeInbox} aria-label={t("common.close")} title={t("common.close")} className={ROUND_BUTTON}><X size={16} aria-hidden="true" /></button>
        </>}>
        <h2 className="truncate text-[15px] leading-5 text-ink">{title}</h2>
      </TeamHeader>
      <div ref={scroller} key={place} className="@container relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-6">
        {work.failed ? <div role="alert" className="px-[9px] pt-2 text-[14px] leading-5 text-ink-secondary"><p>{t("home.failed")}</p><button type="button" onClick={readTeamWorkAgain} className={cn(PRIMARY_BUTTON, "mt-3")}>{t("home.retry")}</button></div>
          : !work.you ? <p role="status" className="px-[9px] pt-2 text-[14px] leading-5 text-ink-tertiary">{t("home.loading")}</p>
            : form ? <WorkForm text={view?.text} groupId={view?.groupId} change={making} onMade={(made) => open(made.threadId)} />
              : moving ? <WorkReassign item={work.byThread.get(moving.threadId) ?? moving} change={making} onDone={() => setMoving(null)} />
                : item ? <WorkItem key={item.threadId} item={item} words={words} onOpen={open} onReassign={() => setMoving(item)} onTalk={() => talk(item)} />
                  : threadId ? <p className="px-[9px] pt-2 text-[14px] leading-5 text-ink-tertiary">{t("home.unavailable")}</p>
                    : <WorkList lists={workLists(work.byThread.values(), work.you, shared)} words={words} onOpen={open} />}
        {(form || moving) && making.problem && <p role="alert" className="px-[9px] pt-3 text-[14px] leading-5 text-danger">{making.problem}</p>}
      </div>
    </aside>
  );
}
