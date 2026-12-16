import { useMemo, useState } from "react";
import { useStoreSelector } from "@/state/store-select";
import { CheckCircle2, ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { hiddenFromSidebar } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { threadRowCloser } from "@/lib/room-thread-close";
import { localizedTaskTitle } from "@/lib/task-title";
import type { AppState, Bot, Group } from "@/state/store";
import type { ThreadTarget } from "@/state/thread-navigation";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { attentionRowStatus, roomThreadActivity } from "./SidebarBotActivity";
import { SidebarFold } from "./SidebarFold";
import { SectionChevron } from "./SidebarSectionHeader";
import { rowSelectedSurface } from "./SidebarRowMarkers";
import { threadStatus } from "./inbox/thread-filter";
import { isArchived, threadRecency } from "./SidebarThreadRow";

const LIST_ID = "sidebar-recent-list";
const RECENT_ROWS = 6;
const PREVIEW_ROWS = 3;
const ROW_CLASS = "flex min-h-8 w-full items-center gap-2 rounded-lg pe-3 ps-6 text-start text-[13px] leading-[18px] hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus max-md:min-h-11 touch:min-h-10";

export function SidebarRecentConversations({ bots, groups, routineRuns, viewerEmail, welcoming, selectedId, onOpen }: {
  bots: Bot[];
  groups: Group[];
  routineRuns: AppState["routineRuns"];
  viewerEmail: string | null | undefined;
  welcoming: string | null;
  selectedId: string | null;
  onOpen: (target: ThreadTarget) => void;
}) {
  const openRoomThread = useStoreSelector((state) => state.forkPanel?.kind === "group" && state.forkPanel.ownerId === selectedId ? state.forkPanel.threadId : null);
  const queued = useStoreSelector((state) => state.pendingQueued);
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const entries = useMemo(() => {
    const runThreads = new Set(routineRuns?.map((run) => run.threadId));
    const botEntries = bots.filter((bot) => !bot.hidden && !isPlaceId(bot.id) && bot.id !== welcoming && !hiddenFromSidebar(bot, viewerEmail))
      .flatMap((owner) => (owner.tasks ?? [{ threadId: owner.threadId, title: owner.title, createdAt: 0, updatedAt: owner.messages.at(-1)?.at,
        busy: owner.busy, activity: owner.activity, waitingForTeammates: owner.waitingForTeammates }])
        .filter((task) => !task.routineRunId).map((task) => ({ owner, task })));
    const roomEntries = groups.flatMap((owner) => (owner.tasks ?? [{ threadId: owner.threadId, title: owner.name, createdAt: owner.createdAt, updatedAt: owner.messages.at(-1)?.at }])
      .map((task) => ({ owner, task: { ...task, ...roomThreadActivity(owner, task, bots), closedBy: threadRowCloser(task) } })));
    const sorted = [...botEntries, ...roomEntries]
      .filter(({ task }) => !isArchived(task) && !runThreads.has(task.threadId))
      .map((entry) => ({ ...entry, at: entry.task.lastThreadOrderAt ?? threadRecency(entry.task) }))
      .sort((a, b) => b.at - a.at);
    const rows = sorted.map(({ owner, task }) => {
      const live = { ...task, queued: Boolean(queued[task.threadId]?.length) };
      return { owner, task: live, status: threadStatus(live) };
    });
    const working = rows.filter(({ status }) => status === "working");
    const rest = rows.filter(({ status }) => status !== "working");
    return [...working, ...rest].slice(0, Math.max(RECENT_ROWS, working.length));
  }, [bots, groups, routineRuns, viewerEmail, welcoming, queued]);
  if (!entries.length) return null;

  const label = t("sidebar.section.recentConversations");
  const fold = entries.length > PREVIEW_ROWS + 1 && entries.slice(PREVIEW_ROWS).every(({ owner, task, status }) =>
    status === "finished" &&
    !(selectedId === owner.id && task.threadId === (openRoomThread ?? owner.threadId)));
  const visible = fold && !showAll ? entries.slice(0, PREVIEW_ROWS) : entries;
  return <section aria-label={label} data-sidebar-recent="" className="mb-1">
    <button type="button" aria-expanded={expanded} aria-controls={LIST_ID} onClick={() => setExpanded((open) => !open)}
      className="flex min-h-[30px] w-full items-center gap-1.5 rounded-md px-2 text-start text-[13px] leading-[18px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:min-h-10">
      <span className="truncate">{label}</span>
      <SectionChevron open={expanded} className="ms-auto text-ink-secondary" />
    </button>
    <div id={LIST_ID}>
      <SidebarFold open={expanded} className="">
        {visible.map(({ owner, task, status }) => {
          const current = selectedId === owner.id && task.threadId === (openRoomThread ?? owner.threadId);
          const title = task.title ? localizedTaskTitle(task.title) : t("task.untitledChat");
          const generic = !task.title || title === t("task.mainThread") || title === t("task.untitledChat");
          const { Icon, colorClass, label } = status === "finished"
            ? { Icon: CheckCircle2, colorClass: "text-ink-tertiary", label: t("inbox.filter.finished") }
            : attentionRowStatus(task);
          return <button key={`${owner.id}:${task.threadId}`} type="button" data-sidebar-recent-thread={task.threadId} data-sidebar-recent-status={status}
            aria-current={current ? "page" : undefined} title={`${title} · ${owner.name} · ${label}`}
            onClick={() => onOpen({ botId: owner.id, threadId: task.threadId })} {...readAheadIntent(owner.id, task.threadId)}
            className={cn(ROW_CLASS, current && rowSelectedSurface)}>
            <span className="grid w-8 shrink-0 place-items-center"><Icon size={14} aria-hidden="true" className={colorClass} /></span>
            <span className="min-w-0 flex-1 truncate"><bdi>{generic ? owner.name : title}</bdi></span>
            <span className="sr-only">{label}</span>
            <span dir="auto" className="max-w-[40%] truncate text-[12px] text-ink-secondary">{generic ? title : owner.name}</span>
          </button>;
        })}
        {fold && <button type="button" className={cn(ROW_CLASS, "text-ink-secondary hover:text-ink")} aria-expanded={showAll} aria-controls={LIST_ID} onClick={() => setShowAll(!showAll)}>
          <span className="grid w-8 shrink-0 place-items-center"><ChevronDown size={14} aria-hidden="true" className={showAll ? "rotate-180" : undefined} /></span>
          {showAll ? t("attach.showLess") : t("attach.showMore", { count: entries.length - PREVIEW_ROWS })}
        </button>}
      </SidebarFold>
    </div>
  </section>;
}
