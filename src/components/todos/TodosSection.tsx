import { ExternalLink, FileText, ListTodo, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BACKLOG_STATUSES,
  compareBacklogTasks,
  type BacklogPriority,
  type BacklogStatus,
  type BacklogTask,
  type BacklogTaskListResponse,
} from "../../../shared/backlog";
import { openExternalLink, safeHttpUrl } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { canRevealHostPath, revealBridge, revealHostPath, revealProblemText } from "@/lib/reveal-host-path";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";

type StatusFilter = "all" | BacklogStatus;

const STATUS_LABEL_KEY: Record<BacklogStatus, LocaleKey> = {
  "To Do": "todos.status.todo",
  "In Progress": "todos.status.inProgress",
  "Needs you": "todos.status.needsYou",
  Done: "todos.status.done",
};

const PRIORITY_LABEL_KEY: Record<BacklogPriority, LocaleKey> = {
  high: "todos.priority.high",
  medium: "todos.priority.medium",
  low: "todos.priority.low",
};

const PRIORITY_STYLE: Record<BacklogPriority, string> = {
  high: "bg-danger/10 text-danger",
  medium: "bg-accent/10 text-accent",
  low: "bg-inset text-ink-secondary",
};

const ACTIVE_STATUS_STYLE: Record<BacklogStatus, string> = {
  "To Do": "bg-raised text-ink font-medium shadow-sm",
  "In Progress": "bg-accent/15 text-accent font-medium",
  "Needs you": "bg-warning/15 text-warning font-medium",
  Done: "bg-success/15 text-success font-medium",
};

function referenceLabel(reference: string): string {
  const http = safeHttpUrl(reference);
  if (http) {
    try {
      const parsed = new URL(http);
      const path = parsed.pathname === "/" ? "" : parsed.pathname;
      return `${parsed.host}${path}`;
    } catch {
      return reference;
    }
  }
  const normalized = reference.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : (parts[0] ?? reference);
}

function isWebOrAppUrl(reference: string): boolean {
  return safeHttpUrl(reference) !== null || /^\s*(?:mailto|obsidian):/i.test(reference);
}

async function copyReferencePath(value: string): Promise<boolean> {
  if (typeof window !== "undefined" && window.ogb?.copyText) {
    return window.ogb.copyText(value);
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function TodosSection() {
  const [tasks, setTasks] = useState<BacklogTask[]>([]);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [copiedRef, setCopiedRef] = useState<string | null>(null);
  const [refNotice, setRefNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const fetchTasks = useCallback(async (background = false) => {
    if (background) setRefreshing(true);
    else setLoading(true);
    setLoadError(false);
    try {
      const result = await api<BacklogTaskListResponse>("/api/backlog/tasks");
      if (!mounted.current) return;
      setTasks(Array.isArray(result?.tasks) ? result.tasks : []);
    } catch {
      if (!mounted.current) return;
      setLoadError(true);
    } finally {
      if (mounted.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchTasks(false);
  }, [fetchTasks]);

  const counts = useMemo(() => {
    const map: Record<BacklogStatus, number> = {
      "To Do": 0,
      "In Progress": 0,
      "Needs you": 0,
      Done: 0,
    };
    for (const task of tasks) {
      map[task.status] = (map[task.status] ?? 0) + 1;
    }
    return map;
  }, [tasks]);

  const visibleTasks = useMemo(() => {
    const filtered = filter === "all" ? tasks : tasks.filter((task) => task.status === filter);
    return [...filtered].sort((a, b) => compareBacklogTasks(a, b, { groupByStatus: filter === "all" }));
  }, [filter, tasks]);

  const handleStatusChange = async (task: BacklogTask, nextStatus: BacklogStatus) => {
    if (task.status === nextStatus || savingId === task.id) return;
    const previous = tasks;
    setSaveError(null);
    setSavingId(task.id);
    setTasks((current) =>
      current.map((item) => (item.id === task.id ? { ...item, status: nextStatus } : item)),
    );
    try {
      const result = await api<{ task?: BacklogTask }>(`/api/backlog/tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!mounted.current) return;
      if (result?.task) {
        setTasks((current) =>
          current.map((item) => (item.id === task.id ? result.task! : item)),
        );
      }
    } catch {
      if (!mounted.current) return;
      setTasks(previous);
      setSaveError(t("todos.saveError"));
    } finally {
      if (mounted.current) setSavingId((current) => (current === task.id ? null : current));
    }
  };

  const handleReferenceClick = async (reference: string) => {
    setRefNotice(null);
    if (isWebOrAppUrl(reference)) {
      await openExternalLink(reference);
      return;
    }
    if (canRevealHostPath(reference) && revealBridge()) {
      const outcome = await revealHostPath(reference);
      if (!mounted.current) return;
      const problem = revealProblemText(outcome);
      if (problem) setRefNotice(problem);
      return;
    }
    const copied = await copyReferencePath(reference);
    if (!mounted.current || !copied) return;
    setCopiedRef(reference);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      if (mounted.current) setCopiedRef(null);
    }, 1500);
  };

  return (
    <div className="flex flex-col gap-4" data-testid="todos-section">
      <div className="rounded-xl bg-card p-4">
        <div className="flex items-center gap-2">
          <ListTodo size={16} className="text-accent" />
          <h2 className="min-w-0 flex-1 text-[15px] font-medium text-ink">{t("todos.title")}</h2>
          <span className="text-[12px] text-ink-secondary">{tasks.length}</span>
          <button
            type="button"
            onClick={() => void fetchTasks(true)}
            disabled={loading || refreshing}
            aria-label={t("todos.refresh")}
            title={t("todos.refresh")}
            className="flex items-center gap-1 rounded-lg bg-control px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-raised-hover hover:text-ink disabled:opacity-50"
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : undefined} />
            {t("todos.refresh")}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={t("todos.filterAria")}>
          <button
            type="button"
            data-todo-filter="all"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
            className={cn(
              "flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition-colors",
              filter === "all" ? "bg-raised font-medium text-ink shadow-sm" : "bg-inset text-ink-secondary hover:text-ink",
            )}
          >
            <span>{t("todos.filter.all")}</span>
            <span className="opacity-70">{tasks.length}</span>
          </button>
          {BACKLOG_STATUSES.map((status) => {
            const count = counts[status];
            const active = filter === status;
            const highlightNeedsYou = status === "Needs you" && count > 0 && !active;
            return (
              <button
                key={status}
                type="button"
                data-todo-filter={status}
                aria-pressed={active}
                onClick={() => setFilter(status)}
                className={cn(
                  "flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition-colors",
                  active
                    ? ACTIVE_STATUS_STYLE[status]
                    : highlightNeedsYou
                      ? "bg-warning/10 text-warning hover:bg-warning/15"
                      : "bg-inset text-ink-secondary hover:text-ink",
                )}
              >
                <span>{t(STATUS_LABEL_KEY[status])}</span>
                <span className="opacity-75">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-3" aria-label={t("todos.listAria")}>
        {loadError && (
          <div role="alert" className="rounded-lg bg-danger/10 p-3 text-[12px] text-danger">
            {t("todos.loadError")}
          </div>
        )}
        {saveError && (
          <div role="alert" className="rounded-lg bg-danger/10 p-3 text-[12px] text-danger">
            {saveError}
          </div>
        )}
        {refNotice && (
          <div role="status" className="rounded-lg bg-warning/10 p-3 text-[12px] text-warning">
            {refNotice}
          </div>
        )}
        {loading && (
          <p role="status" className="flex items-center gap-2 p-3 text-[12px] text-ink-secondary">
            <Loader2 size={14} className="animate-spin" />
            {t("todos.loading")}
          </p>
        )}
        {!loading && !loadError && visibleTasks.length === 0 && (
          <div className="rounded-xl border border-dashed border-hairline/50 p-5 text-center text-[13px] text-ink-secondary">
            <ListTodo size={20} className="mx-auto mb-2 opacity-60" />
            {tasks.length === 0 ? t("todos.empty") : t("todos.emptyFiltered")}
          </div>
        )}

        {visibleTasks.map((task) => (
          <article
            key={task.id}
            data-todo-card={task.id}
            className={cn(
              "rounded-xl border bg-card p-3.5",
              task.status === "Needs you" ? "border-warning/40" : "border-hairline/40",
            )}
            aria-label={task.title}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono text-[11px] text-ink-secondary">{task.id}</span>
                {task.priority && (
                  <span
                    data-todo-priority={task.priority}
                    className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", PRIORITY_STYLE[task.priority])}
                  >
                    {t(PRIORITY_LABEL_KEY[task.priority])}
                  </span>
                )}
              </div>
              <span
                data-todo-status={task.status}
                className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px]", ACTIVE_STATUS_STYLE[task.status])}
              >
                {t(STATUS_LABEL_KEY[task.status])}
              </span>
            </div>

            <div className="mt-1.5 text-[13px] font-semibold leading-snug text-ink">{task.title}</div>

            {task.description && (
              <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-ink-secondary">
                {task.description}
              </p>
            )}

            <div
              className="mt-2.5 flex flex-wrap gap-1"
              role="group"
              aria-label={t("todos.statusGroupAria", { title: task.title })}
            >
              {BACKLOG_STATUSES.map((status) => {
                const active = task.status === status;
                return (
                  <button
                    key={status}
                    type="button"
                    data-todo-set-status={status}
                    aria-pressed={active}
                    disabled={savingId === task.id}
                    onClick={() => void handleStatusChange(task, status)}
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[11px] transition-colors disabled:opacity-60",
                      active ? ACTIVE_STATUS_STYLE[status] : "bg-inset text-ink-secondary hover:text-ink",
                    )}
                  >
                    {t(STATUS_LABEL_KEY[status])}
                  </button>
                );
              })}
            </div>

            {task.references.length > 0 && (
              <div className="mt-2.5 flex flex-col gap-1 border-t border-hairline/30 pt-2">
                <span className="text-[11px] text-ink-secondary">{t("todos.references")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {task.references.map((ref) => {
                    const isUrl = isWebOrAppUrl(ref);
                    const isCopied = copiedRef === ref;
                    const actionTitle = isUrl
                      ? `${t("todos.openLink")}: ${ref}`
                      : revealBridge()
                        ? `${t("todos.revealFile")}: ${ref}`
                        : `${t("todos.copyPath")}: ${ref}`;
                    return (
                      <button
                        key={ref}
                        type="button"
                        data-todo-ref={ref}
                        title={actionTitle}
                        onClick={() => void handleReferenceClick(ref)}
                        className="inline-flex max-w-full items-center gap-1 rounded-md bg-inset px-2 py-1 text-[11px] text-accent hover:bg-raised hover:underline"
                      >
                        {isUrl ? (
                          <ExternalLink size={11} className="shrink-0" aria-hidden="true" />
                        ) : (
                          <FileText size={11} className="shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate">{isCopied ? t("todos.copied") : referenceLabel(ref)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
