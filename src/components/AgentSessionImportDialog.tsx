import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, Folder, History, ListFilter, Loader2, RefreshCw, Search, X } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { popoverClosesOnKey, usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { api } from "@/state/api";
import type { ImportAgent } from "@/state/import-agent-session";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { useMenuMotion } from "./MenuMotion";
import { Select } from "./Select";
import { nextMenuIndex } from "./SidebarPopoverMenu";
import { ClaudeMark, CodexMark } from "./ProviderIcons";

type NonNativeReason = "cross-agent" | "managed" | "custom-endpoint";

interface AgentOption {
  id: ImportAgent;
  label: string;
}

const AGENT_LABEL_KEYS: Record<string, Parameters<typeof t>[0]> = {
  claude: "agentSessions.claudeCode",
  codex: "agentSessions.codex",
};

const AGENT_ICONS: Record<string, () => ReactNode> = {
  claude: () => <ClaudeMark size={16} />,
  codex: () => <CodexMark size={16} />,
};

const fallbackAgentLabel = (id: ImportAgent): string => {
  const key = AGENT_LABEL_KEYS[id];
  return key ? t(key) : id;
};

const normalizeAgentOptions = (
  raw: ReadonlyArray<ImportAgent | AgentOption> | undefined,
  fallbackId: ImportAgent,
): AgentOption[] => {
  const parsed = (raw ?? [])
    .map((entry): AgentOption | null => {
      if (typeof entry === "string" && entry.trim()) return { id: entry, label: fallbackAgentLabel(entry) };
      if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.trim()) {
        return { id: entry.id, label: typeof entry.label === "string" && entry.label.trim() ? entry.label : fallbackAgentLabel(entry.id) };
      }
      return null;
    })
    .filter((entry): entry is AgentOption => entry !== null);
  return parsed.length ? parsed : [{ id: fallbackId, label: fallbackAgentLabel(fallbackId) }];
};

interface AgentSession {
  agent: ImportAgent;
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  cwd: string | null;
  folderName: string;
  folderMissing: boolean;
  projectKey: string;
  projectSessions: number;
  updatedAt: number;
  createdAt: number;
  messageCount?: number;
  snippet?: string;
}

interface AgentSessionPage {
  sessions: AgentSession[];
  more?: boolean;
  nextCursor?: string | null;
  total?: number;
  native?: boolean;
  nonNativeReason?: NonNativeReason;
  agentMeta?: Record<string, { native: boolean; nonNativeReason?: NonNativeReason }>;
  agents?: ReadonlyArray<ImportAgent | AgentOption>;
}

interface ProjectGroup {
  key: string;
  name: string;
  path: string;
  hasPath: boolean;
  sessions: AgentSession[];
}

type SessionSort = "updated" | "created";

const FOCUS_REFRESH_THROTTLE_MS = 10_000;
const FIRST_PAGE_CAP = 250;
const SEARCH_DEBOUNCE_MS = 250;
const REFRESH_INDICATOR_DELAY_MS = 150;

const pageUrl = (botId: string, agents: readonly ImportAgent[], query: string, cursor: string | null | undefined, sort: SessionSort): string => {
  const params = new URLSearchParams({ agent: agents.join(",") });
  if (query) params.set("q", query);
  if (cursor) params.set("cursor", cursor);
  if (sort !== "updated") params.set("sort", sort);
  const suffix = params.toString();
  return `/api/bots/${botId}/agent-sessions${suffix ? `?${suffix}` : ""}`;
};

function SearchSnippet({ value }: { value: string }) {
  return <>{value.split(/(\[[^\]]*\])/g).map((part, index) => part.startsWith("[") && part.endsWith("]") && part.length > 2
    ? <mark key={index} className="rounded-sm bg-warning/15 px-0.5 text-ink">{part.slice(1, -1)}</mark>
    : part ? <span key={index}>{part}</span> : null)}</>;
}

function AgentFilterPopover({
  options,
  selected,
  badgeCount,
  agentLabel,
  agentIcon,
  onToggle,
  onSelectAll,
  onClear,
}: {
  options: readonly AgentOption[];
  selected: readonly ImportAgent[];
  badgeCount: number | null;
  agentLabel: (id: ImportAgent) => string;
  agentIcon: (id: ImportAgent) => ReactNode;
  onToggle: (id: ImportAgent) => void;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<"first" | "last" | null>(null);
  const menuId = useId();
  const motion = useMenuMotion(open);

  const close = useCallback((refocus = false) => {
    pendingFocus.current = null;
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  usePopoverDismiss(open, rootRef, () => close(true));

  const enabledMenuItems = useCallback(
    () => (menuRef.current ? [...menuRef.current.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')] : []),
    [],
  );

  useEffect(() => {
    if (!open || !pendingFocus.current) return;
    const edge = pendingFocus.current;
    pendingFocus.current = null;
    const items = enabledMenuItems();
    (edge === "last" ? items.at(-1) : items[0])?.focus();
  }, [open, enabledMenuItems]);

  const allSelected = options.length > 0 && options.every((option) => selected.includes(option.id));
  const noneSelected = selected.length === 0;

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (popoverClosesOnKey({ key: event.key, defaultPrevented: event.defaultPrevented, isComposing: event.nativeEvent.isComposing })) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      close(true);
      return;
    }
    const items = enabledMenuItems();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = nextMenuIndex(event.key, current, items.length);
    if (next != null) {
      event.preventDefault();
      items[next]?.focus();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && items.length > 0) {
      const char = event.key.toLowerCase();
      for (let step = 1; step <= items.length; step += 1) {
        const candidate = items[(Math.max(current, -1) + step) % items.length]!;
        if ((candidate.textContent ?? "").trim().toLowerCase().startsWith(char)) {
          event.preventDefault();
          candidate.focus();
          return;
        }
      }
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("agentSessions.filters")}
        title={t("agentSessions.filters")}
        onClick={(event) => {
          if (!open && event.detail === 0) pendingFocus.current = "first";
          setOpen((current) => !current);
        }}
        onKeyDown={(event) => {
          if (open && popoverClosesOnKey({ key: event.key, defaultPrevented: event.defaultPrevented, isComposing: event.nativeEvent.isComposing })) {
            event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const edge = event.key === "ArrowUp" ? "last" : "first";
          if (open) {
            const items = enabledMenuItems();
            (edge === "last" ? items.at(-1) : items[0])?.focus();
          } else {
            pendingFocus.current = edge;
            setOpen(true);
          }
        }}
        className={cn("ui-icon-button relative shrink-0", open && "bg-ink/[0.08] text-ink")}
      >
        <span className="flex size-4 items-center justify-center">
          <ListFilter size={15} aria-hidden="true" />
        </span>
        {badgeCount !== null && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -end-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-ink px-1 text-[10px] font-medium leading-none tabular-nums text-app"
          >
            {badgeCount}
          </span>
        )}
      </button>

      {motion.shown && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t("agentSessions.filters")}
          {...motion.exitProps}
          onKeyDown={onMenuKeyDown}
          className={cn(
            "absolute end-0 top-full z-40 mt-1.5 flex w-max min-w-[224px] max-w-[min(280px,calc(100vw-2rem))] origin-top-right flex-col gap-0.5 rounded-xl border border-hairline/50 bg-panel p-1.5 shadow-xl",
            motion.className,
          )}
        >
          <div className="flex items-center justify-between gap-3 px-2 py-1">
            <span className="text-[12px] font-medium leading-4 text-ink-tertiary">
              {t("agentSessions.agents")}
            </span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                role="menuitem"
                disabled={allSelected}
                onClick={onSelectAll}
                className="rounded px-1.5 py-0.5 text-[12px] font-medium leading-4 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:bg-ink/[0.06] focus-visible:text-ink focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
              >
                {t("agentSessions.selectAll")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={noneSelected}
                onClick={onClear}
                className="rounded px-1.5 py-0.5 text-[12px] font-medium leading-4 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:bg-ink/[0.06] focus-visible:text-ink focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
              >
                {t("agentSessions.clearSelection")}
              </button>
            </div>
          </div>
          <div className="flex max-h-[min(50vh,340px)] flex-col gap-0.5 overflow-y-auto">
            {options.map((option) => {
              const checked = selected.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  onClick={() => onToggle(option.id)}
                  className="group flex h-[30px] w-full min-w-0 shrink-0 items-center gap-2 rounded-md px-2 text-start text-[13px] leading-[18px] text-ink hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06] focus-visible:outline-none active:bg-ink/[0.08] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent touch:h-10"
                >
                  <span className="flex size-4 shrink-0 items-center justify-center text-ink">
                    {checked && <Check size={13} strokeWidth={2} aria-hidden="true" />}
                  </span>
                  <span className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-4">
                    {agentIcon(option.id)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{agentLabel(option.id)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** Closes itself once the imported conversation is selected. */
export function AgentSessionImportDialog({ bot, agent: nativeAgent, onClose, onReturnFocus }: { bot: Bot; agent: ImportAgent; onClose: () => void; onReturnFocus?: () => void }) {
  const dispatch = useStoreDispatch();
  const [selectedAgents, setSelectedAgents] = useState<ImportAgent[]>([nativeAgent]);
  const [availableAgents, setAvailableAgents] = useState<readonly AgentOption[]>(() => [
    { id: nativeAgent, label: fallbackAgentLabel(nativeAgent) },
  ]);
  const [sessions, setSessions] = useState<AgentSession[] | null>(null);
  const [nativeResume, setNativeResume] = useState(true);
  const [agentMeta, setAgentMeta] = useState<Record<string, { native: boolean; nonNativeReason?: NonNativeReason }>>({});
  const [more, setMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [sort, setSort] = useState<SessionSort>("updated");
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showRefreshing, setShowRefreshing] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const [counts, setCounts] = useState<Record<string, number | null>>({});
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const dialog = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef(false);
  const moreRequest = useRef<AbortController | null>(null);
  const countsRequest = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const loadMoreRef = useRef<() => void>(() => {});
  const morePaused = useRef(false);
  const countedFor = useRef(new Set<string>());
  const hasLoadedOnce = useRef(false);
  const activeFirstRequest = useRef<AbortController | null>(null);
  const refreshedAtRef = useRef<number | null>(null);
  const onFirstPageRef = useRef(false);
  const hasSelectedAgentsRef = useRef(true);
  const loadFirstRef = useRef<(keepList: boolean, silent?: boolean) => void>(() => {});
  refreshedAtRef.current = refreshedAt;
  onFirstPageRef.current = sessions !== null && sessions.length <= FIRST_PAGE_CAP;
  hasSelectedAgentsRef.current = selectedAgents.length > 0;
  const titleId = useId();
  const close = () => { if (!pending.current) onClose(); };
  useModalDialog(dialog, close);
  const returnFocus = useRef(onReturnFocus);
  returnFocus.current = onReturnFocus;
  useEffect(() => () => { returnFocus.current?.(); }, []);
  useEffect(() => () => { moreRequest.current?.abort(); countsRequest.current?.abort(); }, []);
  useEffect(() => { search.current?.focus(); }, []);
  useEffect(() => {
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    if (composing) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setActiveQuery("");
      return;
    }
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      setActiveQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
    };
  }, [query, composing]);
  useEffect(() => {
    if (!refreshing) {
      setShowRefreshing(false);
      return;
    }
    const timer = setTimeout(() => setShowRefreshing(true), REFRESH_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [refreshing]);

  const countKey = (sessionAgent: ImportAgent, id: string) => `${sessionAgent}:${id}`;

  const hydrateInlineCounts = useCallback((items: AgentSession[]) => {
    const inline: Array<[string, number]> = [];
    for (const session of items) {
      if (typeof session.messageCount === "number") {
        const key = countKey(session.agent, session.id);
        countedFor.current.add(key);
        inline.push([key, session.messageCount]);
      }
    }
    if (!inline.length) return;
    setCounts((current) => {
      const next = { ...current };
      for (const [key, count] of inline) next[key] = count;
      return next;
    });
  }, []);

  const requestCounts = useCallback(async (items: AgentSession[], signal: AbortSignal) => {
    const byAgent = new Map<ImportAgent, string[]>();
    for (const session of items) {
      const key = countKey(session.agent, session.id);
      if (countedFor.current.has(key)) continue;
      countedFor.current.add(key);
      const list = byAgent.get(session.agent) ?? [];
      list.push(session.id);
      byAgent.set(session.agent, list);
    }
    if (!byAgent.size) return;

    const entries = [...byAgent.entries()];
    const releaseRemaining = (agentIndex: number, idStart: number) => {
      for (let i = agentIndex; i < entries.length; i += 1) {
        const [sessionAgent, ids] = entries[i]!;
        for (let j = i === agentIndex ? idStart : 0; j < ids.length; j += 1) {
          countedFor.current.delete(countKey(sessionAgent, ids[j]!));
        }
      }
    };

    for (let agentIndex = 0; agentIndex < entries.length; agentIndex += 1) {
      const [sessionAgent, ids] = entries[agentIndex]!;
      for (let start = 0; start < ids.length; start += 50) {
        if (signal.aborted) {
          releaseRemaining(agentIndex, start);
          return;
        }
        const chunk = ids.slice(start, start + 50);
        try {
          const body = await api<{ counts: Record<string, number | null> }>(
            `/api/bots/${bot.id}/agent-sessions/counts?agent=${encodeURIComponent(sessionAgent)}&ids=${encodeURIComponent(chunk.join(","))}`,
            { signal },
          );
          if (signal.aborted || !body?.counts) continue;
          setCounts((current) => {
            const next = { ...current };
            for (const [id, count] of Object.entries(body.counts)) next[countKey(sessionAgent, id)] = count;
            return next;
          });
        } catch {
          for (const id of chunk) countedFor.current.delete(countKey(sessionAgent, id));
          if (signal.aborted) {
            releaseRemaining(agentIndex, start + 50);
            return;
          }
        }
      }
    }
  }, [bot.id]);

  const loadFirst = useCallback((keepList: boolean, silent = false) => {
    moreRequest.current?.abort();
    countsRequest.current?.abort();
    loadingMoreRef.current = false;
    morePaused.current = false;

    if (selectedAgents.length === 0) {
      activeFirstRequest.current = null;
      moreRequest.current = null;
      countsRequest.current = null;
      setMore(false);
      setNextCursor(null);
      setLoadingMore(false);
      setMoreError(null);
      setError(null);
      setRefreshing(false);
      setSessions([]);
      setTotal(0);
      return;
    }

    const controller = new AbortController();
    const countsController = new AbortController();
    moreRequest.current = controller;
    activeFirstRequest.current = controller;
    countsRequest.current = countsController;
    if (!silent) {
      if (list.current) list.current.scrollTop = 0;
      setMore(false);
      setNextCursor(null);
      setLoadingMore(false);
      setMoreError(null);
      setError(null);
      setNativeResume(selectedAgents.every((id) => id === nativeAgent));
      setRefreshing(true);
    }
    if (!keepList) {
      setSessions(null);
      setCollapsed(new Set());
    }
    hasLoadedOnce.current = true;
    void api<AgentSessionPage>(pageUrl(bot.id, selectedAgents, activeQuery, null, sort), { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const listed = Array.isArray(body?.sessions) ? body.sessions : [];
        if (keepList) {
          for (const key of countedFor.current) {
            if (selectedAgents.some((id) => key.startsWith(`${id}:`))) countedFor.current.delete(key);
          }
        }
        setSessions(listed);
        setNativeResume(typeof body?.native === "boolean" ? body.native : selectedAgents.every((id) => id === nativeAgent));
        if (body?.agentMeta && typeof body.agentMeta === "object") {
          setAgentMeta((current) => ({ ...current, ...body.agentMeta }));
        }
        if (Array.isArray(body?.agents) && body.agents.length > 0) {
          setAvailableAgents(normalizeAgentOptions(body.agents, nativeAgent));
        }
        setMore(body?.more === true);
        setNextCursor(typeof body?.nextCursor === "string" ? body.nextCursor : null);
        setTotal(typeof body?.total === "number" ? body.total : listed.length);
        setRefreshedAt(Date.now());
        hydrateInlineCounts(listed);
        void requestCounts(listed, countsController.signal);
      })
      .catch((cause) => { if (!controller.signal.aborted && !silent) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => {
        if (activeFirstRequest.current === controller) activeFirstRequest.current = null;
        if (!controller.signal.aborted && !silent) setRefreshing(false);
      });
    return () => {
      if (activeFirstRequest.current === controller) activeFirstRequest.current = null;
      controller.abort();
      countsController.abort();
    };
  }, [bot.id, selectedAgents, nativeAgent, activeQuery, sort, hydrateInlineCounts, requestCounts]);
  loadFirstRef.current = loadFirst;

  useEffect(() => loadFirst(hasLoadedOnce.current), [loadFirst]);

  useEffect(() => {
    const maybeSilentRefresh = () => {
      if (pending.current || activeFirstRequest.current !== null || loadingMoreRef.current || !onFirstPageRef.current || !hasSelectedAgentsRef.current) return;
      const last = refreshedAtRef.current;
      if (last === null || Date.now() - last < FOCUS_REFRESH_THROTTLE_MS) return;
      loadFirstRef.current(true, true);
    };
    const onVisibilityChange = () => {
      if (!document.hidden) maybeSilentRefresh();
    };
    window.addEventListener("focus", maybeSilentRefresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", maybeSilentRefresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const loadMore = () => {
    if (!nextCursor || !selectedAgents.length || loadingMoreRef.current || pending.current || morePaused.current) return;
    const controller = new AbortController();
    activeFirstRequest.current = null;
    moreRequest.current?.abort();
    moreRequest.current = controller;
    const countsSignal = countsRequest.current?.signal ?? controller.signal;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setMoreError(null);
    void api<AgentSessionPage>(pageUrl(bot.id, selectedAgents, activeQuery, nextCursor, sort), { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const listed = Array.isArray(body?.sessions) ? body.sessions : [];
        setSessions((current) => [...(current ?? []), ...listed]);
        setMore(listed.length > 0 && body?.more === true);
        setNextCursor(typeof body?.nextCursor === "string" ? body.nextCursor : null);
        if (typeof body?.total === "number") setTotal(body.total);
        hydrateInlineCounts(listed);
        void requestCounts(listed, countsSignal);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        morePaused.current = true;
        setMoreError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        loadingMoreRef.current = false;
        if (!controller.signal.aborted) setLoadingMore(false);
      });
  };
  loadMoreRef.current = loadMore;
  const retryMore = () => {
    morePaused.current = false;
    dialog.current?.focus();
    loadMoreRef.current();
  };
  useEffect(() => {
    const root = list.current, sentinel = end.current;
    if (!root || !sentinel || !more || !nextCursor || !sessions?.length) return;
    if (loadingMoreRef.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if ((root.scrollTop > 0 || collapsed.size > 0) && entries.some((entry) => entry.isIntersecting)) loadMoreRef.current();
    }, { root, rootMargin: "200px 0px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [more, nextCursor, loadingMore, sessions, collapsed]);

  const importSession = (session: AgentSession) => {
    if (pending.current || session.folderMissing) return;
    pending.current = true;
    setImporting(countKey(session.agent, session.id));
    setError(null);
    dispatch({
      type: "importAgentSession", botId: bot.id, agent: session.agent, sessionId: session.id, onCreated: onClose,
      onError: (message) => { pending.current = false; setImporting(null); setError(message); },
    });
  };
  const toggleGroup = (key: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const groups = useMemo(() => {
    const grouped = new Map<string, ProjectGroup>();
    for (const session of sessions ?? []) {
      let group = grouped.get(session.projectKey);
      if (!group) {
        group = {
          key: session.projectKey,
          name: session.folderName,
          path: session.cwd ?? t("agentSessions.noFolder"),
          hasPath: Boolean(session.cwd),
          sessions: [],
        };
        grouped.set(session.projectKey, group);
      }
      group.sessions.push(session);
    }
    return [...grouped.values()];
  }, [sessions]);
  const countLabel = (count: number) => count === 1 ? t("agentSessions.messagesOne") : t("agentSessions.messagesMany", { count });
  const labelByAgent = useMemo(() => new Map(availableAgents.map((option) => [option.id, option.label])), [availableAgents]);
  const agentLabel = (value: ImportAgent) => {
    const key = AGENT_LABEL_KEYS[value];
    return key ? t(key) : labelByAgent.get(value) ?? value;
  };
  const agentIcon = (value: ImportAgent) => {
    const renderIcon = AGENT_ICONS[value];
    return renderIcon ? renderIcon() : <History size={16} aria-hidden="true" />;
  };
  const toggleAgent = (id: ImportAgent) => {
    setSelectedAgents((current) => {
      if (current.includes(id)) return current.filter((item) => item !== id);
      const next = new Set([...current, id]);
      const ordered = availableAgents.map((option) => option.id).filter((optionId) => next.has(optionId));
      for (const optionId of next) if (!ordered.includes(optionId)) ordered.push(optionId);
      return ordered;
    });
  };
  const selectAllAgents = () => setSelectedAgents((current) => {
    const next = availableAgents.map((option) => option.id);
    return current.length === next.length && current.every((id, index) => id === next[index]) ? current : next;
  });
  const clearAgents = () => setSelectedAgents((current) => (current.length === 0 ? current : []));
  const noAgentsSelected = selectedAgents.length === 0;
  const filterModified = selectedAgents.length !== 1 || selectedAgents[0] !== nativeAgent;
  const otherSelectedAgents = selectedAgents.filter((id) => id !== nativeAgent);
  const nativeSelectedMeta = selectedAgents.includes(nativeAgent) ? agentMeta[nativeAgent] : undefined;
  const nonNativeHint = noAgentsSelected
    ? null
    : nativeSelectedMeta && !nativeSelectedMeta.native
      ? t("agentSessions.newConversationHint")
      : otherSelectedAgents.length > 0
        ? t("agentSessions.crossAgentHint", {
          native: agentLabel(nativeAgent),
          selected: otherSelectedAgents.map(agentLabel).join(", "),
        })
        : !nativeResume
          ? t("agentSessions.newConversationHint")
          : null;

  return createPortal(<div data-thread-overlay className="animate-fade-in motion-reduce:animate-none fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
    onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div ref={dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby={titleId} aria-busy={(importing !== null || showRefreshing || (sessions === null && !error)) || undefined}
      className="animate-pop-in flex w-full max-w-[600px] flex-col rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="flex items-center gap-2 text-[20px] font-semibold leading-7 tracking-[-0.01em]">
            <History size={18} aria-hidden="true" className="shrink-0" />{t("agentSessions.title")}
          </h2>
          <p className="mt-1 text-[12px] leading-4 text-ink-tertiary">{t("agentSessions.subtitle")}</p>
        </div>
        <div className="mt-0.5 flex shrink-0 items-center gap-0.5">
          <AgentFilterPopover
            options={availableAgents}
            selected={selectedAgents}
            badgeCount={filterModified ? selectedAgents.length : null}
            agentLabel={agentLabel}
            agentIcon={agentIcon}
            onToggle={toggleAgent}
            onSelectAll={selectAllAgents}
            onClear={clearAgents}
          />
          <button type="button" onClick={() => loadFirst(true)} disabled={importing !== null || refreshing || noAgentsSelected}
            aria-label={t("agentSessions.refresh")} title={t("agentSessions.refresh")} className="ui-icon-button shrink-0">
            <RefreshCw size={15} aria-hidden="true" className={cn(showRefreshing && "animate-spin motion-reduce:animate-none")} />
          </button>
          <button type="button" onClick={close} disabled={importing !== null}
            aria-label={t("common.close")} title={t("common.close")} className="ui-icon-button -me-1 shrink-0"><X size={16} aria-hidden="true" /></button>
        </div>
      </div>

      <label className="relative mt-4 block">
        <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-ink-tertiary" />
        <input ref={search} type="search" value={query} onChange={(event) => setQuery(event.target.value)} disabled={importing !== null}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => { setComposing(false); setQuery(event.currentTarget.value); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (debounceTimer.current !== null) {
              clearTimeout(debounceTimer.current);
              debounceTimer.current = null;
            }
            setActiveQuery(event.currentTarget.value.trim());
          }}
          dir="auto" placeholder={t("agentSessions.search")} aria-label={t("agentSessions.search")} autoComplete="off" spellCheck={false}
          className="w-full rounded-lg border border-hairline/50 bg-inset py-2 ps-8 pe-3 text-[13px] text-ink placeholder:text-ink-tertiary focus:border-focus focus:outline-none disabled:opacity-50" />
      </label>

      {nonNativeHint && <p className="mt-2 text-[12px] leading-4 text-ink-tertiary">
        {nonNativeHint}
      </p>}

      <p role="status" className="mt-2 flex min-h-4 items-center gap-1.5 text-[12px] leading-4 text-ink-tertiary">
        {(sessions === null && !error) || showRefreshing ? <>
          <Loader2 size={11} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
          {sessions === null
            ? activeQuery ? t("agentSessions.searching") : t("agentSessions.loading")
            : t("agentSessions.refreshing")}
        </> : refreshedAt ? t("agentSessions.refreshed", { time: relativeTime(refreshedAt) }) : null}
      </p>

      {error && <div className="mt-1 min-w-0">
        <p role="alert" dir="auto" className="text-[12px] leading-relaxed text-danger">{error}</p>
        <button type="button" onClick={() => { dialog.current?.focus(); loadFirst(sessions !== null); }} className="mt-1 rounded-lg px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised">{t("agentSessions.retry")}</button>
      </div>}
      {noAgentsSelected && !error && <div role="status" className="mt-2 flex items-center justify-between gap-2 text-[13px] text-ink-secondary">
        <span>{t("agentSessions.noAgentsSelected")}</span>
        <button type="button" onClick={selectAllAgents}
          className="shrink-0 rounded-lg border border-hairline/50 px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-ink/[0.06]">{t("agentSessions.selectAll")}</button>
      </div>}
      {!noAgentsSelected && sessions !== null && sessions.length === 0 && !error && <p role="status" className="mt-2 text-[13px] text-ink-secondary">
        {activeQuery ? t("agentSessions.noMatch") : t("agentSessions.empty")}
      </p>}
      {sessions !== null && sessions.length > 0 && <div className="mt-1 flex items-center justify-between gap-2">
        <p role="status" className="min-w-0 truncate text-[12px] leading-4 tabular-nums text-ink-tertiary">{t("agentSessions.count", { shown: sessions.length, total: Math.max(total, sessions.length) })}</p>
        <Select value={sort} onChange={(event) => setSort(event.target.value as SessionSort)} disabled={importing !== null}
          aria-label={t("agentSessions.sort")} variant="quiet" size="sm" className="w-[132px] shrink-0">
          <option value="updated">{t("agentSessions.sort.updated")}</option>
          <option value="created">{t("agentSessions.sort.created")}</option>
        </Select>
      </div>}
      {sessions !== null && sessions.length > 0 && <div ref={list} className="mt-2 max-h-[min(52vh,420px)] overflow-y-auto">
        {groups.map((group) => {
          const isCollapsed = collapsed.has(group.key);
          const groupCount = Math.max(group.sessions.length, group.sessions[0]!.projectSessions);
          return <section key={group.key} className="border-b border-hairline/30 last:border-b-0">
            <button type="button" onClick={() => toggleGroup(group.key)} aria-expanded={!isCollapsed}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-start hover:bg-ink/[0.04]">
              {isCollapsed ? <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" /> : <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary" />}
              <Folder size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
              <span className="min-w-0 flex-1">
                <span dir="auto" className="block truncate text-[13px] font-semibold text-ink">{group.name}</span>
                <span dir={group.hasPath ? "ltr" : "auto"} className="block truncate font-mono text-[11px] text-ink-tertiary" title={group.path}>{group.path}</span>
              </span>
              <span className="shrink-0 rounded-full bg-ink/[0.07] px-1.5 py-0.5 text-[11px] tabular-nums text-ink-secondary">{groupCount}</span>
            </button>
            {!isCollapsed && <ul className="pb-1 ps-3">
              {group.sessions.map((session) => {
                const rowKey = countKey(session.agent, session.id);
                return <li key={rowKey}>
                  <button type="button" disabled={importing !== null || session.folderMissing} onClick={() => importSession(session)}
                    aria-busy={(importing === rowKey) || undefined} title={session.folderMissing ? t("agentSessions.folderMissing") : undefined}
                    className="flex w-full min-w-0 flex-col gap-1 rounded-md px-2 py-2 text-start hover:bg-ink/[0.06] disabled:opacity-60">
                    <span dir="auto" className="truncate text-[13px] font-medium text-ink">{session.title}</span>
                    {session.snippet ? <span dir="auto" className="line-clamp-2 text-[12px] leading-snug text-ink-secondary">
                      <SearchSnippet value={session.snippet} />
                    </span> : session.preview && <span dir="auto" className="line-clamp-2 text-[12px] leading-snug text-ink-secondary">
                      <span className="text-ink-tertiary">{session.previewRole === "bot" ? `${t("agentSessions.agent")}: ` : `${t("agentSessions.you")}: `}</span>
                      {session.preview}
                    </span>}
                    <span className="flex min-w-0 items-center gap-x-1.5 gap-y-1 text-[11px] text-ink-tertiary">
                      <span className="flex size-3 shrink-0 items-center justify-center [&>svg]:size-3">{agentIcon(session.agent)}</span>
                      <span className="shrink-0">{agentLabel(session.agent)}</span>
                      {counts[rowKey] != null && <><span aria-hidden="true">·</span><span className="shrink-0">{countLabel(counts[rowKey]!)}</span></>}
                      {session.model && <><span aria-hidden="true">·</span><span className="truncate font-mono">{session.model}</span></>}
                      <span className="ms-auto shrink-0 ps-1">{relativeTime(sort === "created" ? session.createdAt : session.updatedAt)}</span>
                      {importing === rowKey && <Loader2 size={12} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />}
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="inline-flex min-w-0 items-center gap-1 rounded-full border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-tertiary">
                        <Folder size={9} aria-hidden="true" className="shrink-0" />
                        <span className="truncate">{session.folderName}</span>
                      </span>
                      {session.folderMissing && <span className="rounded-full border border-danger/40 px-1.5 py-0.5 text-[11px] text-danger">{t("agentSessions.folderMissing")}</span>}
                    </span>
                  </button>
                </li>;
              })}
            </ul>}
          </section>;
        })}
        {more && nextCursor && <div ref={end} className="flex min-h-6 items-center justify-center gap-2 py-1">
          {loadingMore && <p role="status" className="flex items-center gap-1.5 text-[12px] text-ink-tertiary">
            <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            {t("agentSessions.loadingMore")}
          </p>}
          {moreError && !loadingMore && <>
            <p role="alert" dir="auto" className="text-[12px] text-danger">{moreError}</p>
            <button type="button" onClick={retryMore} disabled={importing !== null || loadingMore}
              className="shrink-0 rounded-lg px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised disabled:opacity-40">{t("agentSessions.retry")}</button>
          </>}
        </div>}
      </div>}
      <div className="mt-5 flex justify-end">
        <button type="button" onClick={close} disabled={importing !== null}
          className="rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised disabled:opacity-40">{t("common.cancel")}</button>
      </div>
    </div>
  </div>, document.body);
}
