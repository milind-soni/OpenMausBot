import { useMemo, useState } from "react";
import { useStoreSelector } from "@/state/store-select";
import { CheckCircle2, ChevronRight, Zap } from "lucide-react";
import { cn } from "@/lib/cn";
import { hiddenFromSidebar } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { threadRowCloser } from "@/lib/room-thread-close";
import { localizedTaskTitle } from "@/lib/task-title";
import { activityStepLabel } from "@/lib/live-activity";
import { useMinuteTick } from "@/lib/minute-tick";
import { lastNonReceipt } from "@/lib/receipts";
import { visibleMessages, type AppState, type Bot, type Group } from "@/state/store";
import type { ThreadTarget } from "@/state/thread-navigation";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { attentionRowStatus, roomThreadActivity, runningRoutineRuns } from "./SidebarBotActivity";
import { rowSelectedSurface } from "./SidebarRowMarkers";
import { threadStatus } from "./inbox/thread-filter";
import { formatUpdatedAt, isArchived, threadRecency, threadUpdatedLabel } from "./SidebarThreadRow";

const RECENT_ROWS = 6;
const ROW_CLASS = "flex min-h-8 w-full items-center gap-1.5 rounded-md px-2 text-start leading-[18px] hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus max-md:min-h-11";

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
  const now = useMinuteTick();
  const { entries, runs } = useMemo(() => {
    const runThreads = new Set(routineRuns?.map((run) => run.threadId));
    const visibleBots = bots.filter((bot) => !bot.hidden && !isPlaceId(bot.id) && bot.id !== welcoming && !hiddenFromSidebar(bot, viewerEmail));
    const runs = visibleBots.flatMap(owner => runningRoutineRuns(owner).map(task => ({ owner, task })));
    const botEntries = visibleBots.flatMap((owner) => (owner.tasks ?? [{ threadId: owner.threadId, title: owner.title, createdAt: 0, updatedAt: owner.messages.at(-1)?.at,
        busy: owner.busy, activity: owner.activity, waitingForTeammates: owner.waitingForTeammates }])
        .filter((task) => !task.routineRunId).map((task) => ({ owner, task })));
    const roomEntries = groups.flatMap((owner) => (owner.tasks ?? [{ threadId: owner.threadId, title: owner.name, createdAt: owner.createdAt, updatedAt: owner.messages.at(-1)?.at }])
      .map((task) => ({ owner, task: { ...task, ...roomThreadActivity(owner, task, bots), closedBy: threadRowCloser(task) } })));
    const sorted = [...botEntries, ...roomEntries]
      .filter(({ task }) => !isArchived(task) && !runThreads.has(task.threadId))
      .map((entry) => ({ ...entry, at: entry.task.lastThreadOrderAt ?? threadRecency(entry.task) }))
      .sort((a, b) => b.at - a.at);
    const working: typeof sorted = [];
    const rest: typeof sorted = [];
    for (const entry of sorted) {
      (threadStatus({ ...entry.task, queued: Boolean(queued[entry.task.threadId]?.length) }) === "working" ? working : rest).push(entry);
    }
    return { entries: [...working, ...rest].slice(0, Math.max(RECENT_ROWS, working.length)), runs };
  }, [bots, groups, routineRuns, viewerEmail, welcoming, queued]);
  if (!entries.length && !runs.length) return null;

  const label = t("sidebar.section.recentConversations");
  return <section aria-label={label} data-sidebar-recent="" className="mb-1">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}
      className={cn(ROW_CLASS, "text-[13px] text-ink-secondary hover:text-ink")}>
      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
      <span className="truncate">{label}</span>
    </button>
    {expanded && entries.map(({ owner, task }) => {
      const current = selectedId === owner.id && task.threadId === (openRoomThread ?? owner.threadId);
      const title = task.title ? localizedTaskTitle(task.title) : t("task.untitledChat");
      const live = { ...task, queued: Boolean(queued[task.threadId]?.length) };
      const status = threadStatus(live);
      const { Icon, colorClass, label } = status === "finished"
        ? { Icon: CheckCircle2, colorClass: "text-ink-tertiary", label: t("inbox.filter.finished") }
        : attentionRowStatus(live);
      const active = status !== "finished";
      const last = status === "working" && owner.threadId === task.threadId && "modelSelection" in owner && !owner.switchingTo
        ? lastNonReceipt(visibleMessages(owner)) : undefined;
      const started = "turnStartedAt" in task ? task.turnStartedAt : undefined;
      const currentStep = (task.busy || task.activity === "working") && !("handoff" in task && task.handoff) && (!started || (last?.at ?? 0) >= started);
      const activity = currentStep && last?.kind === "activity" && last.tool && last.tool.ok === undefined && !last.comm
        ? activityStepLabel({ name: last.tool.name }) : label;
      const at = Math.max(task.updatedAt ?? 0, last?.at ?? 0, started ?? 0);
      const stamp = active && at > 0 && Number.isFinite(new Date(at).getTime()) ? formatUpdatedAt(at) : "";
      return <button key={`${owner.id}:${task.threadId}`} type="button" data-sidebar-recent-thread={task.threadId} data-sidebar-recent-status={status}
        aria-current={current ? "page" : undefined} title={`${title} · ${owner.name} · ${activity}${stamp ? " · " + stamp : ""}`}
        onClick={() => onOpen({ botId: owner.id, threadId: task.threadId })} {...readAheadIntent(owner.id, task.threadId)}
        className={cn(ROW_CLASS, "ps-6 text-[13px] text-ink", current && rowSelectedSurface)}>
        <Icon size={12} aria-hidden="true" className={cn("shrink-0", colorClass)} />
        <span className={cn("min-w-0 flex-1", active && "py-1")}>
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <span className="max-w-[40%] truncate text-[12px] text-ink-secondary">{owner.name}</span>
          </span>
          {active ? <span className="flex items-center gap-2 text-[12px] leading-4 text-ink-secondary">
            <span className="flex-1 truncate">{activity}</span>
            {stamp && <time dateTime={new Date(at).toISOString()} title={stamp}>{threadUpdatedLabel(at, now)}</time>}
          </span> : <span className="sr-only">{label}</span>}
        </span>
      </button>;
    })}
    {expanded && runs.map(({ owner, task }) => (
      <button key={task.threadId} type="button" data-sidebar-recent-run={task.threadId}
        className={cn(ROW_CLASS, "ps-6 text-[12px] text-ink-secondary")}
        onClick={() => onOpen({ botId: owner.id, threadId: task.threadId })}>
        <Zap size={12} aria-hidden="true" className="shrink-0" />
        <span className="shrink-0">{t("chat.automation.openRun")}</span>
        <span className="min-w-0 flex-1 truncate">{localizedTaskTitle(task.title)}</span>
        <span className="max-w-[35%] truncate">{owner.name}</span>
      </button>
    ))}
  </section>;
}
