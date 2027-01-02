import { useSharedClock } from "@/lib/shared-clock";
import { memo, useEffect, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, BellOff, Brain, Check, ChevronRight, CircleCheck, CircleDashed, Clock, Clock3, FolderInput, Link2, Link2Off, Loader2, Monitor, MoreHorizontal, PanelRightOpen, Pin, PinOff, RefreshCw, Star, TextCursorInput, Trash2 } from "lucide-react";
import type { Action, AppState, Bot, BotProject, InstanceInfo, Task } from "@/state/store";
import { threadOwnModel, ThreadModelMark } from "./BotModelBadge";
import { api } from "@/state/store";
import type { RoutineRun } from "@/lib/routines";
import { cn } from "@/lib/cn";
import { MENU_SHEET } from "./menu-recipe";
import { useHeldMenuMotion } from "./MenuMotion";
import { intlLocale, t } from "@/lib/i18n";
import { nextRename } from "@/lib/rename";
import { imeComposing } from "@/lib/send-key";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { isTickable, opensRowMenuFromKey } from "@/lib/bulk-select";
import { threadLinkServer, threadRefUrl, threadWebRefUrl } from "@/lib/thread-refs";
import { copyText } from "@/lib/copy-text";
import { ConfirmDialog } from "./ConfirmDialog";
import { threadLinkLabel } from "../../shared/thread-link";
import { isSnoozed, orderedThreadList } from "../../shared/wire";
import { Select } from "./Select";
import { WorkingTimer } from "./WorkingIndicator";
import { MainThreadMark, rowSelectedSurface } from "./SidebarRowMarkers";
import { useHeldText } from "./SidebarWorkingStep";
import { localizedTaskTitle } from "@/lib/task-title";
import { useAdvancedMode } from "@/lib/interface-mode";
import { sortSidebarThreads, type SidebarThreadSort } from "@/lib/sidebar-view";
import { openBotSettings } from "./bot-panel/panel-link";
import { ShareRowItems } from "./conversation-share/ShareRowItems";
import { SubagentBadge } from "./SubagentBadge";
import { readAheadIntent } from "@/state/use-thread-prefetch";

export { isSnoozed, orderedThreadList };

type ThreadRowTask = Pick<Task, "threadId" | "title" | "routineRunId" | "sharedChat" | "private" | "shared" | "sharedWith" | "projectId" | "busy" | "activity" | "unread" | "openedBy" | "closedBy" | "archivedAt" | "snoozedUntil" | "waitingForTeammates" | "link" | "turnStartedAt" | "modelSelection"> & {
  queued?: boolean;
  pinned?: boolean;
  createdAt?: number;
  updatedAt?: number;
  lastThreadOrderAt?: number;
};

export function formatUpdatedAt(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  return new Date(at).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "short" });
}

export function threadUpdatedLabel(at: number, now: number): string {
  if (stampClock(at, now) === undefined) return formatUpdatedAt(at);
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return t("task.updated.justNow");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("task.updated.minutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (seconds < 86_400) return t("task.updated.hours", { count: hours });
  const days = Math.round(hours / 24);
  if (days === 1) return t("task.updated.yesterday");
  return t("task.updated.days", { count: days });
}

/** The bot panel's short age beside a conversation's title: "59m", "9h", "3d", then the day once a week has passed. */
export function threadShortAge(at: number, now: number | undefined): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  if (now === undefined) return new Date(at).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" });
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return t("task.updated.justNow");
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit, unitDisplay: "narrow" }).format(count);
}

export function stampClock(at: number, now: number): number | undefined {
  if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(now)) return undefined;
  return Math.max(0, Math.round((now - at) / 1000)) < 7 * 86_400 ? now : undefined;
}

export function threadRecency(task: { updatedAt?: number; createdAt?: number }): number {
  if (typeof task.updatedAt === "number" && Number.isFinite(task.updatedAt)) return task.updatedAt;
  if (typeof task.createdAt === "number" && Number.isFinite(task.createdAt)) return task.createdAt;
  return 0;
}

export function threadOpenerLabel(task: Pick<Task, "openedBy">): string | null {
  const name = task.openedBy?.name.trim();
  return name ? t("task.openedBy", { name }) : null;
}

export function threadByline(task: Pick<Task, "openedBy" | "closedBy" | "archivedAt" | "snoozedUntil">): string | null {
  const closer = task.closedBy?.name.trim();
  if (closer) return t("task.closedBy", { name: closer });
  if (isArchived(task)) return t("task.archived");
  return isSnoozed(task) ? t("task.snoozed") : threadOpenerLabel(task);
}

/** Present, not truthy: a thread stored with archivedAt: 0 is archived. */
export const isArchived = (task: Pick<Task, "archivedAt">): boolean => task.archivedAt !== undefined;

const nextSixPm = () => {
  const when = new Date();
  when.setHours(18, 0, 0, 0);
  if (when.getTime() <= Date.now()) when.setDate(when.getDate() + 1);
  return when.getTime();
};

const tomorrowNineAm = () => {
  const when = new Date();
  when.setDate(when.getDate() + 1);
  when.setHours(9, 0, 0, 0);
  return when.getTime();
};

export const isWorking = (task: Pick<Task, "activity" | "busy">): boolean => task.activity === "working" || Boolean(task.busy);

const isWaitingOnTeammate = (task: Pick<Task, "waitingForTeammates">): boolean =>
  task.waitingForTeammates === true;

const needsPerson = (task: ThreadRowTask, activeId: string) =>
  task.threadId === activeId || task.activity === "waiting-on-you" || Boolean(task.unread);

const demandsAttention = (task: ThreadRowTask, activeId: string) =>
  needsPerson(task, activeId) || isWorking(task) || isWaitingOnTeammate(task) || Boolean(task.queued);

export function partitionHelperThreads<T extends ThreadRowTask>(tasks: T[], activeId: string, query = "", folders: BotProject[] = [], mainId?: string): { own: T[]; helpers: T[] } {
  if (query.trim()) return { own: tasks, helpers: [] };
  const own: T[] = [];
  const helpers: T[] = [];
  for (const task of tasks) {
    const filed = folders.some((folder) => folder.id === task.projectId);
    const helper = Boolean(task.openedBy) && task.threadId !== mainId && task.pinned !== true && !filed && !(task.openedBy?.helper ? needsPerson : demandsAttention)(task, activeId) &&
      !task.closedBy && !isArchived(task) && !isSnoozed(task);
    (helper ? helpers : own).push(task);
  }
  return { own, helpers };
}

export function HelperThreadGroup<T>({ tasks, renderThread }: { tasks: T[]; renderThread: (task: T) => ReactNode }) {
  return <FoldedThreadGroup kind="helper" label={t("task.helperGroup")} tasks={tasks} renderThread={renderThread} />;
}

/** A closed group of thread rows under a heading with its count, opened in place. */
function FoldedThreadGroup<T>({ kind, label, tasks, renderThread }: { kind: "helper" | "archived"; label: string; tasks: T[]; renderThread: (task: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  if (tasks.length === 0) return null;
  return <div data-sidebar-helper-threads={kind === "helper" ? "" : undefined} data-sidebar-archived-threads={kind === "archived" ? "" : undefined}>
    <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} aria-label={t(open ? "task.collapseNamed" : "task.expandNamed", { name: label })}
      className="flex min-h-8 w-full items-center gap-1.5 rounded-md py-1 ps-1.5 pe-3 text-start text-[12px] text-ink-secondary hover:bg-raised/30 hover:text-ink">
      <ChevronRight aria-hidden="true" size={12} className={cn("shrink-0 transition-transform", open ? "rotate-90" : "rtl:-scale-x-100")} />
      <span className="truncate">{label}</span>
      <span className="shrink-0 text-[12px] opacity-50">{tasks.length}</span>
    </button>
    {open && <div role="group" aria-label={label}>{tasks.map(renderThread)}</div>}
  </div>;
}

export function sidebarArchivedThreads<T extends ThreadRowTask>(tasks: T[], activeId: string, mainId?: string): T[] {
  return orderedThreadList(tasks.filter((task) => isArchived(task) && !isWorking(task) && task.pinned !== true && task.threadId !== activeId && task.threadId !== mainId));
}

/** Search and bulk selection keep every chat in place. Otherwise, Show all included, archived chats move into their own section. */
export function archivedAside<T extends ThreadRowTask>(ownTasks: T[], activeId: string, mainId: string | undefined, query: string, inPlace: boolean): { archived: T[]; away: (task: { threadId: string }) => boolean } {
  const archived = query.trim() || inPlace ? [] : sidebarArchivedThreads(ownTasks, activeId, mainId);
  const awayIds = new Set(archived.map((task) => task.threadId));
  return { archived, away: (task) => awayIds.has(task.threadId) };
}

export function ArchivedThreadGroup<T>({ tasks, renderThread }: { tasks: T[]; renderThread: (task: T) => ReactNode }) {
  return <FoldedThreadGroup kind="archived" label={t("task.archivedGroup")} tasks={tasks} renderThread={renderThread} />;
}

const UNGROUPED_THREAD_LIMIT = 10;

export function UngroupedThreadList<T extends ThreadRowTask>({ botId, tasks, activeId, heading, expanded: forceExpanded, renderThread }: {
  botId: string;
  tasks: T[];
  activeId?: string;
  heading: boolean;
  expanded: boolean;
  renderThread: (task: T) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (forceExpanded || tasks.length <= UNGROUPED_THREAD_LIMIT) setExpanded(false); }, [forceExpanded, tasks.length]);
  const priority = (task: T) => task.threadId === activeId ? 0 : task.pinned ? 1 : 2;
  const ordered = [...tasks].sort((a, b) => priority(a) - priority(b));
  const disclosure = tasks.length > UNGROUPED_THREAD_LIMIT && !forceExpanded;
  const visible = disclosure ? ordered.slice(0, UNGROUPED_THREAD_LIMIT) : tasks;
  const hidden = disclosure ? ordered.slice(UNGROUPED_THREAD_LIMIT) : [];
  const listId = `ungrouped-threads-${botId}`;
  return <>
    {(heading && tasks.length > 0 || disclosure) && <div className="pl-6 pr-3 pb-1 pt-2 text-[12px] leading-4 text-ink-tertiary">{t("task.list")}</div>}
    {visible.map(renderThread)}
    {disclosure && <>
      <div id={listId} role="group" aria-label={t("task.list")} hidden={!expanded}>{expanded && hidden.map(renderThread)}</div>
      {/* Below the rows it shows, so Show less stays at the end of the list. */}
      <button type="button" data-sidebar-ungrouped-disclosure="" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded((value) => !value)}
        className="inline-flex h-7 items-center ps-6 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">
        {expanded ? t("attach.showLess") : t("attach.showMore", { count: hidden.length })}
      </button>
    </>}
  </>;
}

/** A bot's main thread leads every list of its threads, above pinned ones and whatever was written in last. */
export function mainThreadFirst<T extends { threadId: string }>(tasks: T[], mainId?: string): T[] {
  const main = tasks.find((task) => task.threadId === mainId);
  return main ? [main, ...tasks.filter((task) => task !== main)] : tasks;
}

/** Default list shows each routine's newest run only; older runs stay under "Show all". The first rows it keeps are the newest by `sort`. */
export function visibleSidebarThreads<T extends ThreadRowTask>(tasks: T[], activeId: string, query = "", folders: BotProject[] = [], showAll = false, routineRuns: readonly Pick<RoutineRun, "routineId" | "threadId" | "createdAt">[] = [], mainId?: string, openLimit = 5, sort: SidebarThreadSort = "recent"): T[] {
  const needle = query.trim().toLowerCase();
  if (needle) {
    return tasks.filter((task) => task.title.toLowerCase().includes(needle) || folders.some((folder) => folder.id === task.projectId && folder.name.toLowerCase().includes(needle)));
  }
  if (showAll) return tasks;
  let open = 0;
  const runOf = new Map(routineRuns.flatMap((run) => run.threadId ? [[run.threadId, run] as const] : []));
  // Newest by the run's start, not sidebar order (an older run that finished later sorts first), among runs the list can show.
  const newestRun = new Map<string, Pick<RoutineRun, "routineId" | "createdAt">>();
  for (const task of tasks) {
    const run = runOf.get(task.threadId);
    if (!run || task.pinned === true || task.openedBy?.burstId || isArchived(task)) continue;
    if ((task.closedBy || isSnoozed(task)) && !demandsAttention(task, activeId)) continue;
    const seen = newestRun.get(run.routineId);
    if (!seen || run.createdAt > seen.createdAt) newestRun.set(run.routineId, run);
  }
  return sortSidebarThreads(tasks, sort).filter((task) => {
    if (task.pinned === true || task.threadId === mainId) return true;
    if (task.openedBy?.burstId) return task.threadId === activeId || demandsAttention(task, activeId);
    if (isArchived(task)) return task.threadId === activeId || isWorking(task);
    const run = runOf.get(task.threadId);
    if (run && newestRun.get(run.routineId) !== run) return demandsAttention(task, activeId);
    return task.closedBy || isSnoozed(task)
      ? demandsAttention(task, activeId)
      : open++ < openLimit || demandsAttention(task, activeId);
  });
}

export const nextSnoozeExpiry = (tasks: readonly Pick<Task, "snoozedUntil">[], now = Date.now()): number | undefined =>
  tasks.reduce<number | undefined>((soonest, task) => {
    const until = task.snoozedUntil;
    return until !== undefined && until > 0 && until > now ? Math.min(soonest ?? Number.POSITIVE_INFINITY, until) : soonest;
  }, undefined);

export function useSnoozeExpiry(tasks: readonly Pick<Task, "snoozedUntil">[]): void {
  const [tick, rerender] = useState(0);
  const next = nextSnoozeExpiry(tasks);
  useEffect(() => {
    if (next === undefined) return;
    // setTimeout treats delays above 2^31-1 ms as ~0, so distant deadlines are rechecked in bounded chunks.
    const id = window.setTimeout(() => rerender((count) => count + 1), Math.max(1, Math.min(2_147_483_647, next - Date.now() + 1)));
    return () => window.clearTimeout(id);
  }, [next, tick]);
}

export function useRevealedThreadRow(reveal: AppState["revealThread"], currentThreadId: string | null) {
  useEffect(() => {
    if (!reveal || reveal.threadId !== currentThreadId) return;
    const row = document.querySelector<HTMLElement>(`[data-sidebar-thread-row="${CSS.escape(reveal.threadId)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [reveal, currentThreadId]);
}

export function useRelativeNow(): number {
  return useSharedClock(30_000);
}
const attentionRank = (task: ThreadRowTask, activeId: string): number => {
  if (task.activity === "waiting-on-you") return 0;
  if (isWaitingOnTeammate(task)) return 2;
  if (task.busy || task.activity === "working") return 1;
  if (task.queued) return 3;
  if (task.unread) return 4;
  if (task.threadId === activeId) return 5;
  return 6;
};

export function orderedSidebarThreads<T extends ThreadRowTask>(tasks: T[], activeId: string): T[] {
  return tasks
    .map((task, index) => ({ task, index, rank: attentionRank(task, activeId) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.task);
}

/** The store actions behind a bot's thread-row menu, for every list that draws that bot's threads. */
export function threadRowActions(botId: string, dispatch: Dispatch<Action>) {
  return {
    onRename: (task: { threadId: string }, title: string) => dispatch({ type: "renameTask", botId, threadId: task.threadId, title }),
    onRegenerateTitle: (task: { threadId: string }, onSettled: (ok: boolean) => void) => dispatch({ type: "regenerateTaskTitle", botId, threadId: task.threadId, onSettled }),
    onDelete: (task: { threadId: string }) => dispatch({ type: "deleteTask", botId, threadId: task.threadId }),
    onMove: (task: { threadId: string }, projectId: string | null) => dispatch({ type: "updateTask", botId, threadId: task.threadId, patch: { projectId } }),
    onArchive: (task: { threadId: string }, archivedAt: number | null) => dispatch({ type: "updateTask", botId, threadId: task.threadId, patch: { archivedAt } }),
    onPin: (task: { threadId: string }, pinned: boolean) => dispatch({ type: "updateTask", botId, threadId: task.threadId, patch: { pinned } }),
    onSetMain: (task: { threadId: string }) => dispatch({ type: "updateBot", botId, patch: { mainThreadChoice: task.threadId } }),
    onSnooze: (task: { threadId: string }, snoozedUntil: number | null) => dispatch({ type: "updateTask", botId, threadId: task.threadId, patch: { snoozedUntil } }),
    onLink: (task: { threadId: string }, link: string | null) => dispatch({ type: "updateTask", botId, threadId: task.threadId, patch: { link } }),
    onMemory: () => openBotSettings(dispatch, "memory", { botId }),
    onOpenBeside: (task: { threadId: string }) => dispatch({ type: "openForkPanel", kind: "bot", ownerId: botId, threadId: task.threadId, focusComposer: true, beside: true }),
  };
}

type ThreadRowProps = {
  task: ThreadRowTask;
  ownerId: string;
  current: boolean;
  folders?: BotProject[];
  activityLabel?: string;
  now?: number;
  locale: string;
  onSelect: (task: ThreadRowTask) => void;
  onRename: (task: ThreadRowTask, title: string) => void;
  onRegenerateTitle?: (task: ThreadRowTask, onSettled: (ok: boolean) => void) => void;
  onDelete: (task: ThreadRowTask) => void;
  onMove?: (task: ThreadRowTask, folderId: string | null) => void;
  onArchive?: (task: ThreadRowTask, archivedAt: number | null) => void;
  onPin?: (task: ThreadRowTask, pinned: boolean) => void;
  onSetMain?: (task: ThreadRowTask) => void;
  onSnooze?: (task: ThreadRowTask, snoozedUntil: number | null) => void;
  onLink?: (task: ThreadRowTask, link: string | null) => void;
  onRefreshPermissions?: (task: ThreadRowTask) => void;
  /** A room's thread: Close marks its work finished (`closedBy` says it is), Reopen takes that back. */
  onSetClosed?: (task: ThreadRowTask, closed: boolean) => void;
  /** Opens the bot's memory for this conversation, once the row has opened it. */
  onMemory?: (task: ThreadRowTask) => void;
  /** Opens the conversation in the side panel. Left out for the one the chat already shows. */
  onOpenBeside?: (task: ThreadRowTask) => void;
  selectMode?: boolean;
  checked?: boolean;
  onToggleSelect?: (task: ThreadRowTask, shiftKey: boolean) => void;
  /** The bot panel's taller row: `preview` (the conversation's last line) under the title, and how long a running turn
   * has worked. */
  panel?: boolean;
  preview?: string;
  place?: string;
  /** The bot's main thread ("Set as main thread"). */
  main?: boolean;
  subagentMessages?: readonly import("@/state/store").Message[];
  /** The row sits under an Archived heading, which already says so. */
  inArchive?: boolean;
  /** The row can be dragged into one of its bot's folders, or out of one. */
  draggable?: boolean;
  /** With `instances`: a sidebar row marks a conversation that runs on another model than this, its bot's. */
  defaultModel?: Bot["modelSelection"];
  instances?: InstanceInfo[];
};

const sameFields = <T extends object>(a: T, b: T): boolean => {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
};

const sameThreadRow = ({ task: previousTask, ...previous }: ThreadRowProps, { task, ...next }: ThreadRowProps): boolean =>
  sameFields(previousTask, task) && sameFields(previous, next);

function SetMainThreadItem({ main, onPick }: { main: boolean; onPick: () => void }) {
  if (useOwnerOrAdmin() !== true || window.ogb?.remoteClient?.active === true) return null;
  return <button type="button" disabled={main} title={main ? t("sidebar.bot.simple.isMainThread") : undefined} onClick={onPick} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40"><Star size={16} />{t("sidebar.bot.simple.setMainThread")}</button>;
}

export const SidebarThreadRow = memo(function SidebarThreadRow({ task, ownerId, current, folders, onSelect, onRename, onRegenerateTitle, onDelete, onMove, onArchive, onPin, onSetMain, onSnooze, onLink, onRefreshPermissions, onSetClosed, onMemory, onOpenBeside, activityLabel: liveActivity, now, selectMode = false, checked = false, onToggleSelect, panel = false, preview, place, main = false, inArchive = false, subagentMessages, draggable = false, defaultModel, instances }: ThreadRowProps) {
  const activityLabel = useHeldText(liveActivity);
  // Simple mode's menu keeps what a person needs for a conversation; Advanced adds the rest.
  const advanced = useAdvancedMode();
  const [menu, setMenu] = useState<ThreadMenuAt | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(task.title);
  const displayTitle = localizedTaskTitle(task.title);
  const previewAsTitle = Boolean(preview) && (!task.title || task.title === "New thread");
  const finishing = useRef(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const status = task.activity === "waiting-on-you" ? t("task.waiting") : isWaitingOnTeammate(task) ? t("task.waitingOnTeammate") : isWorking(task) ? activityLabel ?? t("chat.activity.working") : task.queued ? t("task.queued") : null;
  const byline = threadByline(task);
  const placed = panel && place !== undefined;
  const metaByline = inArchive && byline === t("task.archived") ? null : byline;
  const updatedAt = threadRecency(task);
  const updatedStamp = formatUpdatedAt(updatedAt);
  const updatedLabel = panel ? threadShortAge(updatedAt, now) : now === undefined ? updatedStamp : threadUpdatedLabel(updatedAt, now);
  const closed = Boolean(task.closedBy) && !status;
  const ownModel = !panel && defaultModel && instances ? threadOwnModel(task, { modelSelection: defaultModel }, instances) : null;
  const archived = isArchived(task);
  const snoozed = isSnoozed(task);
  const tickable = isTickable(task);
  const choose = (event: React.MouseEvent) => { if (!selectMode) onSelect(task); else if (tickable) onToggleSelect?.(task, event.shiftKey); };
  const contextMenu = (event: React.MouseEvent) => { event.preventDefault(); if (!selectMode) openMenu(event.clientX, event.clientY); };
  const openMenu = (x: number, y: number) => setMenu(threadMenuAt(x, y));
  const startRename = () => { if (task.sharedChat) return; finishing.current = false; setDraft(task.title); setRenaming(true); setMenu(null); };
  const menuSheet = useThreadRowMenu({ task, displayTitle, ownerId, folders, main, menu, setMenu, actionRef, onStartRename: startRename, onSelect, onRegenerateTitle, onDelete, onMove,
    onArchive, onPin, onSetMain, onSnooze, onLink, onRefreshPermissions, onSetClosed, onMemory, onOpenBeside });
  const finishRename = (save: boolean) => {
    if (finishing.current) return;
    finishing.current = true;
    const title = save ? nextRename(task.title, draft) : null;
    setRenaming(false);
    if (title) onRename(task, title);
  };
  const markers = <>
    {ownModel && <ThreadModelMark model={ownModel} />}
    {task.pinned === true && <Pin size={11} className="shrink-0 text-ink-secondary" aria-label={t("sidebar.bot.pin")} />}
    {task.activity === "waiting-on-you" ? (placed ? null : <span className="shrink-0 text-[12px] font-medium leading-4 text-warning">{t("task.waiting")}</span>) : isWaitingOnTeammate(task) ? <Clock3 size={11} className="shrink-0 text-ink-secondary" aria-label={t("task.waitingOnTeammate")} /> : isWorking(task) && !panel ? <><SubagentBadge messages={subagentMessages ?? []} threadId={task.threadId} /><Loader2 size={11} className="shrink-0 animate-spin text-success" aria-label={activityLabel ?? t("chat.activity.working")} /></> : task.queued ? <span className="shrink-0 text-[10px] text-ink-secondary">{t("task.queued")}</span> : closed && !panel ? <CircleCheck size={12} role="img" data-thread-done="" className="shrink-0 text-ink-tertiary" aria-label={t("task.closed")} /> : null}
    {task.unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unread")} />}
  </>;
  const heading = <span className={cn("flex min-w-0 flex-1 items-baseline gap-1.5", panel && !placed && "max-md:pe-6 touch:pe-6")}>
    <span dir="auto" title={previewAsTitle ? preview : undefined} className={cn("min-w-0 flex-1 max-w-max truncate", task.unread && "font-semibold text-ink", (closed || archived || snoozed) && !current && "text-ink-tertiary")}>{previewAsTitle ? preview : displayTitle}</span>
    {main && <MainThreadMark className="self-center" threadTitle={previewAsTitle ? undefined : displayTitle} />}
    {byline && !placed && (
      <span className="min-w-0 max-w-[45%] shrink truncate font-normal text-ink-tertiary">{byline}</span>
    )}
    {/* The row's ⋯ takes the time's place while the row is pointed at. */}
    {panel && updatedLabel && <time dateTime={new Date(updatedAt).toISOString()} className="ms-auto shrink-0 text-[12px] font-normal tabular-nums text-ink-tertiary md:group-hover/thread:opacity-0 md:group-has-[[aria-expanded]:focus-visible]/thread:opacity-0 touch:opacity-0">{updatedLabel}</time>}
  </span>;
  return <>
    <div className={cn("group/thread relative flex min-w-0 items-center rounded-md", selectMode && checked ? "bg-accent/10" : current ? rowSelectedSurface : "hover:bg-raised/50", panel && cn("items-start rounded-[8px]", current ? "bg-ink/[0.07]" : "hover:bg-ink/[0.04]"))}>
      {renaming ? <input autoFocus value={draft} maxLength={80} aria-label={t("task.renameAria")}
        onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)} onBlur={() => finishRename(true)}
        onKeyDown={(event) => { if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; } if (event.key === "Enter") { event.preventDefault(); finishRename(true); } else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finishRename(false); } }}
        dir="auto" className="m-1 min-w-0 flex-1 rounded border border-accent/50 bg-inset px-2 py-1 text-[13px] text-ink outline-none" /> : <button
        type="button" data-sidebar-thread-row={task.threadId} aria-current={current ? "page" : undefined} draggable={draggable || undefined} data-look="sidebar-thread"
        title={[displayTitle, updatedStamp, status, closed ? t("task.closed") : null, archived ? t("task.archived") : null, snoozed ? t("task.snoozed") : null, task.unread ? t("task.unread") : null].filter(Boolean).join(" · ")}
        {...(selectMode ? { role: "checkbox", "aria-checked": checked, "aria-disabled": !tickable, "aria-label": t("task.bulk.rowCheck", { title: displayTitle }) } : {})}
        onClick={choose} onDoubleClick={selectMode ? undefined : startRename} onContextMenu={contextMenu} {...(selectMode ? {} : readAheadIntent(ownerId, task.threadId))}
        onKeyDown={(event) => { if (opensRowMenuFromKey(event.key, event.shiftKey, selectMode)) { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(rect.left, rect.bottom); } }}
        className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md pl-6 pr-1 text-left text-[13px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-accent/60", "min-h-8 py-1.5", current ? "font-semibold text-ink" : "text-ink-secondary hover:text-ink", panel && "rounded-[8px] py-2 pl-3.5 pr-3.5 text-[14px] text-ink", selectMode && "pl-1.5", selectMode && !tickable && "cursor-not-allowed opacity-60")}>
        {selectMode && <span aria-hidden="true" title={tickable ? undefined : t("task.bulk.running")}
          className={cn("flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border", checked ? "border-accent bg-accent text-white" : "border-ink-tertiary", !tickable && "opacity-50")}>
          {checked && <Check size={10} strokeWidth={3} />}
        </span>}
        {placed ? <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2 pe-6">
            {heading}
            <span data-thread-markers="" className="flex shrink-0 items-center gap-2 self-center empty:hidden">{markers}</span>
            <span data-thread-status="" className={cn("shrink-0 text-[12px] font-normal tabular-nums", task.activity === "waiting-on-you" ? "text-warning" : isWorking(task) ? "text-success" : "text-ink-tertiary")}>
              {task.activity === "waiting-on-you" ? t("task.waiting")
                : isWorking(task) ? <>{t("chat.activity.working")}{task.turnStartedAt ? <> <WorkingTimer since={task.turnStartedAt} /></> : null}</>
                : updatedLabel && <time dateTime={new Date(updatedAt).toISOString()}>{updatedLabel}</time>}
            </span>
          </span>
          {(place || metaByline) && <span data-thread-meta="" className="flex min-w-0 items-center gap-1.5 text-[12px] font-normal leading-4 text-ink-tertiary">
            {place && <span data-thread-place="" className="flex min-w-0 items-center gap-1.5">
              <Monitor size={12} aria-hidden="true" className="shrink-0" />
              <span className="truncate">{place}</span>
            </span>}
            {place && metaByline && <span aria-hidden="true">·</span>}
            {metaByline && <span data-thread-byline="" className="min-w-0 truncate">{metaByline}</span>}
          </span>}
        </span> : panel ? <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {heading}
          {preview && <span dir="auto" className="min-w-0 truncate text-[13px] font-normal text-ink-secondary">{preview}</span>}
          {isWorking(task) && <span data-thread-working="" className="flex items-center gap-1 text-[12px] font-normal text-success">
            {t("chat.activity.working")}{task.turnStartedAt ? <><span aria-hidden="true">·</span><WorkingTimer since={task.turnStartedAt} /></> : null}
            <SubagentBadge messages={subagentMessages ?? []} threadId={task.threadId} />
          </span>}
        </span> : preview && !previewAsTitle ? <span className="flex min-w-0 flex-1 flex-col">
          {heading}
          <span dir="auto" title={preview} className="min-w-0 truncate text-[12px] font-normal leading-4 text-ink-tertiary">{preview}</span>
        </span> : heading}
      </button>}
      {advanced && task.link && <a href={task.link} target="_blank" rel="noreferrer" dir="ltr" title={task.link} aria-label={t("task.openLink", { link: threadLinkLabel(task.link) ?? task.link })}
        className={cn("shrink-0 rounded px-1 font-mono text-[12px] text-ink-secondary hover:bg-raised hover:text-ink outline-none focus-visible:ring-1 focus-visible:ring-accent/60 [unicode-bidi:isolate]", panel && "mt-2.5")}>{threadLinkLabel(task.link) ?? t("task.link")}</a>}
      {!renaming && !placed && <span className={cn("flex shrink-0 cursor-pointer select-none items-center gap-2 px-1", panel && "pt-2.5 empty:hidden")} onClick={choose} onContextMenu={contextMenu}>
        {updatedLabel && !panel && <time dateTime={new Date(updatedAt).toISOString()} className="shrink-0 tabular-nums text-[12px] font-medium leading-4 text-ink-secondary">{updatedLabel}</time>}
        {markers}
      </span>}
      {!selectMode && !panel && !renaming && onOpenBeside && <button type="button" data-thread-open-beside="" aria-label={t("task.openBesideNamed", { title: displayTitle })} title={t("task.openBeside")}
        onClick={() => onOpenBeside(task)}
        className="flex h-6 w-0 shrink-0 items-center justify-center overflow-hidden rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:w-6 focus-visible:opacity-100 group-hover/thread:w-6 group-hover/thread:opacity-100 max-md:hidden touch:w-6 touch:opacity-70">
        <PanelRightOpen size={13} aria-hidden="true" className="rtl:-scale-x-100" />
      </button>}
      {!selectMode && <button ref={actionRef} type="button" aria-label={t("task.actions", { title: displayTitle })} aria-expanded={Boolean(menu)}
        onClick={(event) => { if (menu) { setMenu(null); return; } const rect = event.currentTarget.getBoundingClientRect(); openMenu(rect.left, rect.bottom); }}
        className={cn("mr-0.5 flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover/thread:opacity-100 max-md:opacity-70 touch:opacity-70", panel && "absolute end-1.5 top-1.5 me-0")}>
        <MoreHorizontal size={13} />
      </button>}
    </div>
    {menuSheet}
  </>;
}, sameThreadRow);

export type ThreadMenuAt = { left: number; top: number };
/** The menu's width (`w-[220px]`), for a control that lines the menu up with its own end. */
export const THREAD_MENU_WIDTH = 220;
export const threadMenuAt = (x: number, y: number): ThreadMenuAt =>
  ({ left: Math.max(8, Math.min(x, window.innerWidth - 228)), top: Math.max(8, Math.min(y, window.innerHeight - 230)) });

type ThreadMenuProps = Pick<ThreadRowProps, "task" | "ownerId" | "folders" | "main" | "onRegenerateTitle" | "onDelete" | "onMove" | "onArchive" | "onPin" | "onSetMain"
  | "onSnooze" | "onLink" | "onRefreshPermissions" | "onSetClosed" | "onMemory" | "onOpenBeside"> & {
  menu: ThreadMenuAt | null;
  setMenu: Dispatch<SetStateAction<ThreadMenuAt | null>>;
  /** The control that opened the menu: a click on it is not a click outside, and focus returns to it. */
  actionRef: RefObject<HTMLButtonElement | null>;
  onStartRename: () => void;
  onSelect?: (task: ThreadRowTask) => void;
  displayTitle: string;
  /** More rows above Delete; each closes the menu with the function it is given. */
  extra?: (close: () => void) => ReactNode;
  /** False for a room's only thread, which a room keeps. */
  deletable?: boolean;
};

/** A thread row's menu and its delete confirmation, for every list that draws a thread with its actions. */
export function useThreadRowMenu({ task, displayTitle, ownerId, folders, main = false, menu, setMenu, actionRef, onStartRename, onSelect, onRegenerateTitle, onDelete, onMove, onArchive, onPin, onSetMain, onSnooze, onLink, onRefreshPermissions, onSetClosed, onMemory, onOpenBeside, extra, deletable = true }: ThreadMenuProps): ReactNode {
  const advanced = useAdvancedMode();
  const wide = useMediaQuery(SIDEBAR_INLINE, true);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  useEffect(() => {
    setPublicUrl(null);
    if (!menu) return;
    let active = true;
    void api<{ publicUrl?: string | null }>("/api/settings/custom-domain", { background: true }).then((domain) => {
      if (active) setPublicUrl(domain.publicUrl || null);
    }).catch(() => { if (active) setPublicUrl(null); });
    return () => { active = false; };
  }, [menu]);
  const webLink = publicUrl ? threadWebRefUrl({ botId: ownerId, threadId: task.threadId }, publicUrl) : null;
  const menuMotion = useHeldMenuMotion(menu);
  const [deleting, setDeleting] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const archived = isArchived(task);
  const snoozed = isSnoozed(task);
  const menuRef = useRef<HTMLDivElement>(null);
  const copyLink = () => {
    setMenu(null);
    void copyText(threadRefUrl({ botId: ownerId, threadId: task.threadId }, publicUrl && threadLinkServer(publicUrl)));
  };
  const regenerateTitle = () => {
    if (!onRegenerateTitle || regenerating) return;
    setRegenerating(true);
    onRegenerateTitle(task, (ok) => { setRegenerating(false); if (ok) setMenu(null); });
  };
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !actionRef.current?.contains(event.target)) setMenu(null);
    };
    window.addEventListener("mousedown", outside);
    return () => window.removeEventListener("mousedown", outside);
  }, [menu, setMenu, actionRef]);
  useEffect(() => {
    if (!menu || !menuRef.current) return;
    const keepOnScreen = () => {
      const el = menuRef.current;
      if (!el) return;
      const top = Math.max(8, window.innerHeight - el.offsetHeight - 8);
      setMenu((current) => (current && current.top > top ? { ...current, top } : current));
    };
    keepOnScreen();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keepOnScreen);
    observer?.observe(menuRef.current);
    window.addEventListener("resize", keepOnScreen);
    return () => { observer?.disconnect(); window.removeEventListener("resize", keepOnScreen); };
  }, [menu, setMenu]);
  return <>
    {menuMotion.shown && menuMotion.value && createPortal(<div ref={menuRef} data-thread-overlay role="group" aria-label={t("task.actions", { title: displayTitle })} style={menuMotion.value}
      className={cn("fixed z-50 max-h-[calc(100vh-16px)] w-[220px] overflow-y-auto", MENU_SHEET, menuMotion.className)} {...menuMotion.exitProps}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(null); actionRef.current?.focus(); } }}>
      {wide && onOpenBeside && <button type="button" onClick={() => { setMenu(null); onOpenBeside(task); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover max-md:hidden"><PanelRightOpen size={16} className="rtl:-scale-x-100" />{t("task.openBeside")}</button>}
      {advanced && <button type="button" onClick={copyLink} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><Link2 size={16} />{t("task.copyLink")}</button>}
      {advanced && webLink && <button type="button" onClick={() => { setMenu(null); void copyText(webLink); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><Link2 size={16} />{t("task.copyLink")} (HTTP{webLink.startsWith("https:") ? "S" : ""})</button>}
      {!task.sharedChat && <button type="button" onClick={onStartRename} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><TextCursorInput size={16} />{t("task.renameAria")}</button>}
      {onMemory && <button type="button" data-thread-memory="" onClick={() => { setMenu(null); onSelect?.(task); onMemory(task); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><Brain size={16} />{t("memory.title")}</button>}
      {advanced && <ShareRowItems botId={ownerId} task={task} onPicked={() => setMenu(null)} />}
      {advanced && onRegenerateTitle && !task.sharedChat && <button type="button" disabled={regenerating} aria-busy={regenerating} onClick={regenerateTitle} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40">{regenerating ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}{regenerating ? t("task.regeneratingTitle") : t("task.regenerateTitle")}</button>}
      {advanced && !main && onMove && Boolean(folders?.length) && <label className="block rounded-md px-2 py-1.5 text-[13px] text-ink"><span className="mb-1 flex items-center gap-2 text-ink-secondary"><FolderInput size={16} />{t("folder.move")}</span>
        <Select size="sm" className="w-full" aria-label={t("folder.moveNamed", { title: task.title })} value={folders?.some((folder) => folder.id === task.projectId) ? task.projectId : ""}
          onChange={(event) => { onMove(task, event.target.value || null); setMenu(null); }}>
          <option value="">{t("folder.none")}</option>{folders?.map((folder) => <option key={folder.id} value={folder.id}>{folder.emoji ? `${folder.emoji} ` : ""}{folder.name}</option>)}
        </Select>
      </label>}
      {onPin && <button type="button" onClick={() => { setMenu(null); onPin(task, task.pinned !== true); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover">{task.pinned === true ? <PinOff size={16} /> : <Pin size={16} />}{task.pinned === true ? t("sidebar.bot.unpin") : t("sidebar.bot.pin")}</button>}
      {onSetMain && !task.routineRunId && !task.private && !archived && <SetMainThreadItem main={main} onPick={() => { setMenu(null); onSetMain(task); }} />}
      {advanced && onLink && task.link && <button type="button" onClick={() => { setMenu(null); onLink(task, null); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><Link2Off size={16} />{t("task.removeLink")}</button>}
      {onSetClosed && <button type="button" data-thread-close={task.closedBy ? "reopen" : "close"} onClick={() => { setMenu(null); onSetClosed(task, !task.closedBy); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover">{task.closedBy ? <CircleDashed size={16} /> : <CircleCheck size={16} />}{task.closedBy ? t("task.reopenThread") : t("task.closeThread")}</button>}
      {onArchive && <button type="button" disabled={isWorking(task)} onClick={() => { setMenu(null); onArchive(task, isArchived(task) ? null : Date.now()); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40">{archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}{archived ? t("task.unarchive") : t("task.archive")}</button>}
      {advanced && onSnooze && <div className="px-2 pt-1">
        <span className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary"><Clock size={16} />{t("task.snooze")}</span>
        <div className="mt-0.5 flex flex-col">
          {[{ label: t("task.snoozeUntilActivity"), at: 0 }, { label: t("task.snoozeTonight"), at: nextSixPm() }, { label: t("task.snoozeTomorrow"), at: tomorrowNineAm() }].map((preset) => (
            <button key={preset.label} type="button" disabled={isWorking(task)} onClick={() => { setMenu(null); onSnooze(task, preset.at); }} className="flex w-full items-center rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40">{preset.label}</button>
          ))}
        </div>
      </div>}
      {advanced && onSnooze && snoozed && <button type="button" onClick={() => { setMenu(null); onSnooze(task, null); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover"><BellOff size={16} />{t("task.stopSnoozing")}</button>}
      {advanced && onRefreshPermissions && <button type="button" disabled={isWorking(task)} title={t("task.refreshPermissionsHint")} onClick={() => { setMenu(null); onRefreshPermissions(task); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40"><RefreshCw size={16} />{t("task.refreshPermissions")}</button>}
      {extra?.(() => setMenu(null))}
      {deletable && <button type="button" disabled={isWorking(task)} onClick={() => { setMenu(null); setDeleting(true); }} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-danger hover:bg-menu-hover disabled:opacity-40"><Trash2 size={16} />{t("task.deleteAria")}</button>}
    </div>, document.body)}
    <ConfirmDialog open={deleting} title={t("task.deleteConfirm")} body={t("task.deleteBody", { title: task.title })} confirmLabel={t("task.deleteAria")}
      onCancel={() => setDeleting(false)} onConfirm={() => { if (!isWorking(task)) onDelete(task); setDeleting(false); }} returnFocusRef={actionRef} />
  </>;
}
