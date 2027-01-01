import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, MessageSquare, Plus, Search } from "lucide-react";

import { OpenBesideButton } from "../OpenBesideButton";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import type { LocaleKey } from "@/locales";
import { api, currentTaskBot, openBotThread, visibleMessages, type Bot, type Message } from "@/state/store";
import { UnfinishedJobs } from "./UnfinishedJobs";
import { lastLine } from "../sidebar-preview";
import { formatUpdatedAt, isArchived, isWorking, mainThreadFirst, orderedThreadList, SidebarThreadRow, stampClock, threadRecency, threadRowActions, threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { filterTasks } from "../TaskPicker";
import { useConversationSide } from "../TeamSideSwitch";
import { tasksOfSide } from "@/state/team-side";
import type { SimplePageId } from "./page-registry";
import { labelIconButtonCls, ListHeading, panelCardSurfaceCls, RowIcon, rowCls, ShowMoreRow } from "./rows";
import { localizedTaskTitle } from "@/lib/task-title";
import { useSettingsPlace } from "../settings/settings-place";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { canRenameBotThread } from "../thread-rename";
import { useThreadRenameMenu, type ThreadRenameRowProps } from "../ThreadContextMenu";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

export const CONVERSATIONS_SHOWN = 3;
const PANEL_ROW_LOOK = "[&_.font-semibold]:font-medium [&_time]:text-[12px] [&_time]:text-ink-tertiary [&_span.bg-accent]:size-2";
const LAST_LINE_PAGE = 8;
const MAX_CACHED = 200;

type Page = { messages?: Message[]; activeLeafId?: string | null };
const fetched = new Map<string, Message[]>();
/** Each conversation keeps only the lines of its newest fetched change, shown until the next change's lines arrive. */
const newestKey = new Map<string, string>();
const requests = new Map<string, { promise: Promise<Message[] | undefined>; signal?: AbortSignal; promote?: () => void }>();
let generation = 0;

const lineKey = (task: { threadId: string; updatedAt?: number; createdAt?: number }, generation: number) => JSON.stringify([task.threadId, threadRecency(task), generation]);
/** A conversation's newest saved lines, only while they come from the same transcript as the key (a branch move must not show the old branch). */
function latestLines(key: string | undefined): Message[] | undefined {
  if (!key) return undefined;
  const [threadId, , generation] = JSON.parse(key) as [string, number, number];
  const newest = newestKey.get(threadId);
  return newest !== undefined && (JSON.parse(newest) as [string, number, number])[2] === generation ? fetched.get(newest) : undefined;
}

function isOlder(key: string, than: string): boolean {
  const [, recency, generation] = JSON.parse(key) as [string, number, number];
  const [, newerRecency, newerGeneration] = JSON.parse(than) as [string, number, number];
  return generation < newerGeneration || (generation === newerGeneration && recency < newerRecency);
}

function keepLines(threadId: string, key: string, lines: Message[]): void {
  const newest = newestKey.get(threadId);
  if (newest !== undefined && newest !== key && isOlder(key, newest)) return;
  if (newest !== undefined) fetched.delete(newest);
  newestKey.set(threadId, key);
  fetched.set(key, lines);
  if (fetched.size <= MAX_CACHED) return;
  const oldest = fetched.keys().next().value!;
  fetched.delete(oldest);
  newestKey.delete((JSON.parse(oldest) as [string])[0]);
}

function fetchLine(key: string, signal?: AbortSignal, promote?: () => void): Promise<Message[] | undefined> {
  const existing = requests.get(key);
  if (existing) {
    if (existing.signal?.aborted) {
      const retry = () => signal?.aborted ? undefined : fetchLine(key, signal, promote);
      return existing.promise.then(retry, retry);
    }
    if (!signal && existing.promote) {
      const promote = existing.promote;
      existing.promote = undefined;
      promote();
    }
    return existing.promise;
  }
  const [threadId] = JSON.parse(key) as [string, number, number];
  const currentGeneration = generation;
  const entry = { promise: Promise.resolve<Message[] | undefined>(undefined), signal, promote };
  entry.promise = api<Page>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=${LAST_LINE_PAGE}`, signal ? { background: true, signal } : { background: true })
    .then((page) => {
      if (currentGeneration !== generation || signal?.aborted) return;
      const lines = visibleMessages({ messages: page.messages ?? [], activeLeafId: page.activeLeafId ?? undefined });
      keepLines(threadId, key, lines);
      return lines;
    })
    .finally(() => { if (requests.get(key) === entry) requests.delete(key); });
  requests.set(key, entry);
  return entry.promise;
}

/** Each listed conversation's newest messages: the open one from the chat, the rest fetched once per change. */
function useRecentMessages(bot: Bot, threads: readonly { threadId: string; updatedAt?: number; createdAt?: number }[], generations: Record<string, number>): (threadId: string, exact?: boolean) => Message[] | undefined {
  const [, settle] = useState(0);
  const panel = useRef(new Map<string, Message[]>());
  const keyFor = (task: { threadId: string; updatedAt?: number; createdAt?: number }) => lineKey(task, generations[task.threadId] ?? 0);
  const wanted = JSON.stringify(threads.filter((task) => task.threadId !== bot.threadId).map(keyFor));
  useEffect(() => {
    let active = true;
    const keys = new Set<string>(JSON.parse(wanted));
    for (const key of panel.current.keys()) if (!keys.has(key)) panel.current.delete(key);
    for (const key of keys) {
      const cached = fetched.get(key);
      if (cached) panel.current.set(key, cached);
      if (!panel.current.has(key)) void fetchLine(key).then((lines) => {
        if (active && lines) {
          panel.current.set(key, lines);
          settle((count) => count + 1);
        }
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [wanted]);
  const open = visibleMessages(bot);
  const byThread = new Map(threads.map((task) => [task.threadId, keyFor(task)]));
  return (threadId, exact) => threadId === bot.threadId ? open : panel.current.get(byThread.get(threadId) ?? "") ?? fetched.get(byThread.get(threadId) ?? "") ?? (exact ? undefined : latestLines(byThread.get(threadId)));
}

const sidebarQueue = new Map<string, Set<() => void>>();
const sidebarActive = new Map<string, { listeners: Set<() => void>; cancel: () => void }>();
let sidebarRunning = 0;

function startSidebarLines() {
  if (document.visibilityState === "hidden" && sidebarQueue.size) {
    document.addEventListener("visibilitychange", startSidebarLines, { once: true });
    return;
  }
  for (const [key, listeners] of sidebarQueue) {
    if (sidebarRunning >= 4) break;
    sidebarQueue.delete(key);
    if (fetched.has(key)) { for (const notify of listeners) notify(); continue; }
    const controller = new AbortController();
    let released = false;
    let promoted = false;
    let cancelled = false;
    sidebarRunning++;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timeout);
      sidebarRunning--;
    };
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const promote = () => { promoted = true; release(); startSidebarLines(); };
    const cancel = () => { if (!listeners.size && !promoted) { cancelled = true; controller.abort(); } };
    const active = { listeners, cancel };
    sidebarActive.set(key, active);
    const aborted = new Promise<void>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const existingPanelRequest = requests.has(key) && !requests.get(key)?.promote;
    const request = fetchLine(key, controller.signal, promote);
    if (existingPanelRequest) release();
    void Promise.race([request, aborted]).then(() => {
      if (!controller.signal.aborted) for (const notify of listeners) notify();
    }).catch(() => {}).finally(() => {
      if (sidebarActive.get(key) === active) sidebarActive.delete(key);
      if (cancelled && listeners.size) sidebarQueue.set(key, listeners);
      release();
      startSidebarLines();
    });
  }
}

export function useSidebarRecentMessages(bot: Bot, task: { threadId: string; updatedAt?: number; createdAt?: number }, onScreen: boolean, generation: number): Message[] | undefined {
  const [, settle] = useState(0);
  const key = lineKey(task, generation);
  useEffect(() => {
    if (!onScreen || task.threadId === bot.threadId || fetched.has(key)) return;
    const active = sidebarActive.get(key);
    const listeners = active?.listeners ?? sidebarQueue.get(key) ?? new Set<() => void>();
    const notify = () => settle((count) => count + 1);
    listeners.add(notify);
    if (!active) { sidebarQueue.set(key, listeners); startSidebarLines(); }
    return () => {
      listeners.delete(notify);
      if (!listeners.size && sidebarQueue.get(key) === listeners) sidebarQueue.delete(key);
      sidebarActive.get(key)?.cancel();
    };
  }, [onScreen, key, task.threadId, bot.threadId]);
  return task.threadId === bot.threadId ? visibleMessages(bot) : fetched.get(key) ?? latestLines(key);
}

let searchNext: string | null = null;
export function searchThreadsNext(botId: string): void {
  searchNext = botId;
}
function takeSearchNext(botId: string): boolean {
  const asked = searchNext === botId;
  searchNext = null;
  return asked;
}

/** Tests only. */
export function forgetConversationLines(): void {
  generation++;
  fetched.clear();
  newestKey.clear();
  sidebarQueue.clear();
  for (const active of sidebarActive.values()) { active.listeners.clear(); active.cancel(); }
  sidebarActive.clear();
  requests.clear();
}

function useStartNewThread(bot: Bot): (() => void) | undefined {
  const dispatch = useStoreDispatch();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const side = useConversationSide(bot);
  if (bot.yourAccess === "view" || side === "team") return undefined;
  const project = bot.projects?.find((folder) => folder.id === bot.tasks?.find((task) => task.threadId === bot.threadId)?.projectId);
  return () => {
    dispatch({ type: "newTask", botId: bot.id, ...(project ? { projectId: project.id } : {}) });
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
}

export function NewThreadButton({ bot, className, iconSize }: { bot: Bot; className: string; iconSize: number }) {
  const startNew = useStartNewThread(bot);
  if (!startNew) return null;
  const label = t("botPanel.threads.new");
  return (
    <button type="button" data-conversations-new aria-label={label} title={label} aria-keyshortcuts="Meta+T Control+T" onClick={startNew} className={className}>
      <Plus size={iconSize} aria-hidden="true" />
    </button>
  );
}

function useBotThreads(bot: Bot) {
  const state = useStoreSelector((s) => ({ instances: s.instances, pendingQueued: s.pendingQueued, transcriptGeneration: s.transcriptGeneration, drafting: s.newChat?.botId === bot.id }), sameFields), dispatch = useStoreDispatch();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const side = useConversationSide(bot);
  const tasks = bot.tasks ?? [{ threadId: bot.threadId, title: t("task.newShort"), createdAt: 0 }];
  const threads = (side ? tasksOfSide({ ...bot, tasks }, side) : tasks)
    .filter((task) => !task.routineRunId)
    .map((task) => {
      const thread = currentTaskBot(bot, task.threadId);
      return {
        ...task, busy: thread.busy, activity: thread.activity, waitingForTeammates: thread.waitingForTeammates,
        turnStartedAt: thread.turnStartedAt ?? undefined, queued: Boolean(state.pendingQueued[task.threadId]?.length),
      };
    });
  const kept = (task: (typeof threads)[number]) => task.threadId === bot.threadId || task.threadId === bot.mainThreadId;
  const conversations = mainThreadFirst(orderedThreadList(threads.filter((task) => kept(task) || (!isArchived(task) && !task.closedBy))), bot.mainThreadId);
  const ended = orderedThreadList(threads.filter((task) => !kept(task) && !isArchived(task) && Boolean(task.closedBy)));
  const archived = orderedThreadList(threads.filter((task) => isArchived(task) && !kept(task)));
  const latest = useRef({ bot, phone });
  latest.current = { bot, phone };
  const closeOnPhone = useCallback(() => {
    if (latest.current.phone) dispatch({ type: "toggleSettings", open: false });
  }, [dispatch]);
  const select = useCallback((task: { threadId: string }) => {
    const current = latest.current.bot;
    if (task.threadId !== current.threadId) openBotThread(dispatch, current, task.threadId, false);
    closeOnPhone();
  }, [dispatch, closeOnPhone]);
  return { conversations, ended, archived, phone, select, instances: state.instances, transcriptGeneration: state.transcriptGeneration, drafting: state.drafting };
}
type PanelThread = ReturnType<typeof useBotThreads>["conversations"][number];

function useThreadRows(bot: Bot, threads: ReturnType<typeof useBotThreads>, listed: readonly PanelThread[]) {
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const settingsPlace = useSettingsPlace();
  const placeName = settingsPlace.kind === "computer" ? "" : settingsPlace.name;
  const actions = useMemo(() => {
    const { onRename, onRegenerateTitle, onDelete, onMove, onPin, onSetMain, onArchive, onMemory, onOpenBeside } = threadRowActions(bot.id, dispatch);
    return { onRename, onRegenerateTitle, onDelete, onMove, onPin, onSetMain, onArchive, onMemory, onOpenBeside };
  }, [bot.id, dispatch]);
  const recent = useRecentMessages(bot, listed, threads.transcriptGeneration);
  const preview = (threadId: string) => {
    const messages = recent(threadId);
    return messages ? lastLine(currentTaskBot(bot, threadId), messages, threads.instances, false) : undefined;
  };
  const row = (task: PanelThread, inArchive = false) => (
    <div role="listitem" key={task.threadId} data-conversation={task.threadId}>
      <SidebarThreadRow panel preview={preview(task.threadId)} task={task} ownerId={bot.id} current={task.threadId === bot.threadId}
        main={task.threadId === bot.mainThreadId} place={placeName} inArchive={inArchive} folders={bot.projects} now={stampClock(threadRecency(task), now)} locale={activeLocale()} onSelect={threads.select} {...actions}
        onOpenBeside={task.threadId === bot.switchingTo || (!threads.drafting && task.threadId === bot.threadId) ? undefined : actions.onOpenBeside} />
    </div>
  );
  return { preview, row, recent };
}

function ThreadRows({ label, children }: { label: string; children: ReactNode }) {
  return <div role="list" aria-label={label} className={cn("flex flex-col gap-px", PANEL_ROW_LOOK)}>{children}</div>;
}

function ThreadLine({ task, current, now, renaming, rowProps, onSelect, onStartRename, onFinishRename, onOpenBeside }: {
  task: PanelThread;
  current: boolean;
  now: number;
  renaming: boolean;
  rowProps: ThreadRenameRowProps;
  onSelect: (task: PanelThread, clicks: number) => void;
  onOpenBeside?: () => void;
  onStartRename?: () => void;
  onFinishRename: (title: string | null, refocus?: boolean) => void;
}) {
  const at = threadRecency(task);
  const stamp = stampClock(at, now);
  const when = at > 0 ? (stamp === undefined ? formatUpdatedAt(at) : threadUpdatedLabel(at, stamp)) : "";
  const title = localizedTaskTitle(task.title) || t("task.newShort");
  if (renaming) {
    return (
      <div role="listitem" data-conversation={task.threadId} className={cn(rowCls, "min-h-0 w-full rounded-lg px-2.5 py-1.5", current && "bg-ink/[0.06]")}>
        <RowIcon icon={MessageSquare} />
        <ThreadRenameField title={task.title} className="flex-1" onDone={onFinishRename} />
      </div>
    );
  }
  return (
    <div role="listitem" className="group/thread flex items-center">
    <button {...rowProps} type="button" data-conversation={task.threadId} aria-current={current || undefined}
      onClick={(event) => onSelect(task, "pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch" ? 0 : event.detail)} onDoubleClick={onStartRename}
      className={cn(rowCls, "min-h-0 min-w-0 flex-1 rounded-lg px-2.5 py-2 text-start", current ? "bg-ink/[0.06]" : "hover:bg-ink/[0.03]")}>
      <RowIcon icon={MessageSquare} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate text-[14px] font-medium text-ink" title={title}>{title}</span>
      </span>
      {task.activity === "waiting-on-you" ? <span data-thread-status="" className="shrink-0 text-[12px] text-warning">{t("task.waiting")}</span>
        : isWorking(task) ? <span data-thread-status="" data-thread-working="" className="shrink-0 text-[12px] text-success">{t("chat.activity.working")}</span>
        : when && <time dateTime={new Date(at).toISOString()} className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{when}</time>}
    </button>
    {onOpenBeside && <OpenBesideButton title={title} onOpen={onOpenBeside} />}
    </div>
  );
}

export function BotConversations({ bot, onOpen }: { bot: Bot; onOpen: (page: SimplePageId) => void }) {
  const dispatch = useStoreDispatch();
  const { conversations, ended, archived, phone, select, drafting } = useBotThreads(bot);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelSelection = useCallback(() => {
    clearTimeout(pending.current);
    pending.current = undefined;
  }, []);
  useEffect(() => cancelSelection, [bot.id, phone, cancelSelection]);
  const choose = (task: PanelThread, clicks: number) => {
    cancelSelection();
    if (!phone || !clicks || !canRenameBotThread(bot, task)) return select(task);
    if (clicks === 1) pending.current = setTimeout(() => select(task), 300);
  };
  const top = conversations.slice(0, CONVERSATIONS_SHOWN);
  const open = conversations.find((task) => task.threadId === bot.threadId);
  const shown = open && !top.includes(open) ? [...top.slice(0, CONVERSATIONS_SHOWN - 1), open] : top;
  const now = useRelativeNow();
  const advanced = useAdvancedMode();
  const list = useThreadRenameMenu(shown, {
    keyOf: (task) => task.threadId,
    titleOf: (task) => localizedTaskTitle(task.title) || t("task.newShort"),
    canRename: (task) => canRenameBotThread(bot, task),
  });
  const title = t("botPanel.threads.title");

  return (
    <section data-panel-card="conversations" aria-label={title} onContextMenuCapture={cancelSelection} onKeyDownCapture={cancelSelection}>
      <ListHeading action={<>
        <button
          type="button"
          data-conversations-search
          aria-label={t("botPanel.threads.search")}
          title={t("botPanel.threads.search")}
          onClick={() => { searchThreadsNext(bot.id); onOpen("threads"); }}
          className={labelIconButtonCls}
        >
          <Search size={14} aria-hidden="true" />
        </button>
        <NewThreadButton bot={bot} className={labelIconButtonCls} iconSize={14} />
      </>}>{title}</ListHeading>
      <div data-panel-card-surface="" className={cn("py-1", panelCardSurfaceCls(advanced))}>
        <div role="list" aria-label={title} className="px-1">
          {shown.map((task) => (
            <ThreadLine key={task.threadId} task={task} current={task.threadId === bot.threadId} now={now}
              onOpenBeside={!phone && (drafting || (task.threadId !== bot.threadId && task.threadId !== bot.switchingTo)) ? () => { cancelSelection(); threadRowActions(bot.id, dispatch).onOpenBeside(task); } : undefined}
              renaming={list.renamingKey === task.threadId} rowProps={list.rowProps(task)} onSelect={choose}
              onStartRename={canRenameBotThread(bot, task) ? () => { cancelSelection(); list.startRename(task); } : undefined}
              onFinishRename={(next, refocus) => list.finishRename(task, next, refocus, (value) => dispatch({ type: "renameTask", botId: bot.id, threadId: task.threadId, title: value }))} />
          ))}
        </div>
        {conversations.length + ended.length + archived.length > 0 && <ShowMoreRow data-panel-page="threads" onClick={() => onOpen("threads")} />}
      </div>
      {list.menu}
    </section>
  );
}

type GroupId = "working" | "settled" | "ended" | "archived";
const GROUP_LABEL: Record<GroupId, LocaleKey> = {
  working: "botPanel.threads.working",
  settled: "botPanel.threads.settled",
  ended: "botPanel.threads.ended",
  archived: "botPanel.threads.archived",
};

function ThreadGroup({ id, count, open, onToggle, children }: { id: GroupId; count: number; open: boolean; onToggle: () => void; children: ReactNode }) {
  const body = useId();
  const advanced = useAdvancedMode();
  const label = t(GROUP_LABEL[id]);
  return (
    <section data-thread-group={id} className={panelCardSurfaceCls(advanced)}>
      <button
        type="button"
        data-thread-group-toggle={id}
        aria-expanded={open}
        aria-controls={body}
        onClick={onToggle}
        className="flex h-9 w-full items-center gap-2 px-3.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-ink/[0.03] motion-reduce:transition-none"
      >
        <ChevronDown size={12} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-[rotate] duration-[120ms] ease-out motion-reduce:transition-none", !open && "-rotate-90 rtl:rotate-90")} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 font-normal tabular-nums text-ink-tertiary">{count}</span>
      </button>
      <div id={body} hidden={!open} className="px-1 pb-1">
        {open && <ThreadRows label={label}>{children}</ThreadRows>}
      </div>
    </section>
  );
}

export function ThreadsPage({ bot }: { bot: Bot }) {
  const threads = useBotThreads(bot);
  const { conversations, ended, archived } = threads;
  const [query, setQuery] = useState("");
  const [searchFirst] = useState(() => takeSearchNext(bot.id));
  const [folded, setFolded] = useState<ReadonlySet<GroupId>>(() => new Set(["ended", "archived"]));
  const needle = query.trim();
  const { preview, row, recent } = useThreadRows(bot, threads, [...conversations, ...ended, ...(needle || !folded.has("archived") ? archived : [])]);
  const searched = [...conversations, ...ended, ...archived];
  const byTitle = filterTasks(searched, needle);
  const matches = new Set(needle
    ? [...byTitle, ...searched.filter((task) => !byTitle.includes(task) && preview(task.threadId)?.toLowerCase().includes(needle.toLowerCase()))]
    : searched);
  const groups: [GroupId, PanelThread[]][] = [
    ["working", conversations.filter(isWorking)],
    ["settled", conversations.filter((task) => !isWorking(task))],
    ["ended", ended],
    ["archived", archived],
  ];
  const shown = groups.map(([id, tasks]) => [id, tasks.filter((task) => matches.has(task))] as const).filter(([, tasks]) => tasks.length > 0);
  const toggle = (id: GroupId) => setFolded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <div data-panel-threads="" className="flex flex-col gap-3">
      <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline/60 bg-inset px-3 focus-within:border-focus">
        <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
        <input
          autoFocus={searchFirst}
          type="search"
          data-conversations-query
          dir="auto"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !query) return;
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }}
          placeholder={t("botPanel.threads.searchPlaceholder", { name: bot.name })}
          aria-label={t("botPanel.threads.searchPlaceholder", { name: bot.name })}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary [&::-webkit-search-cancel-button]:hidden"
        />
      </label>
      <UnfinishedJobs bot={bot} tasks={conversations.filter((task) => matches.has(task))} recent={(id) => recent(id, true)} select={threads.select} />
      {shown.map(([id, tasks]) => (
        <ThreadGroup key={id} id={id} count={tasks.length} open={Boolean(needle) || !folded.has(id)} onToggle={() => toggle(id)}>
          {tasks.map((task) => row(task, id === "archived"))}
        </ThreadGroup>
      ))}
      {needle && shown.length === 0 && (
        <p className="px-3 py-3 text-[13px] text-ink-secondary">{t("task.noMatch", { query: needle })}</p>
      )}
    </div>
  );
}
