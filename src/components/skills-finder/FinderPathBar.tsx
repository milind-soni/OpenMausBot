import { ChevronRight, Folder, RefreshCw, RotateCcw } from "lucide-react";
import { useState, type DragEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  BOT_DRAG_MIME,
  isWritableLocation,
  SKILL_DRAG_MIME,
  type FinderBaseLocation,
  type FinderBreadcrumb,
  type FinderLocation,
} from "./finder-model";

function PathCrumb({
  crumb,
  isLast,
  onNavigate,
  onDrop,
}: {
  crumb: FinderBreadcrumb;
  isLast: boolean;
  onNavigate: (loc: FinderLocation) => void;
  onDrop: (target: FinderBaseLocation, e: DragEvent) => void;
}) {
  const [over, setOver] = useState(false);
  const droppable = crumb.location.kind !== "skill" && isWritableLocation(crumb.location);

  return (
    <button
      type="button"
      onClick={() => onNavigate(crumb.location)}
      onDragOver={droppable ? (e) => {
        const types = Array.from(e.dataTransfer.types ?? []);
        if (types.length > 0 && !types.includes(SKILL_DRAG_MIME) && !types.includes(BOT_DRAG_MIME) && !types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = e.altKey ? "copy" : "move";
        setOver(true);
      } : undefined}
      onDragLeave={droppable ? () => setOver(false) : undefined}
      onDrop={droppable ? (e) => {
        e.preventDefault();
        setOver(false);
        if (crumb.location.kind !== "skill") onDrop(crumb.location, e);
      } : undefined}
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] leading-[14px] tracking-[-0.01em] transition-colors motion-reduce:transition-none",
        over && "bg-accent/20 text-ink ring-1 ring-accent",
        !over && isLast ? "font-medium text-ink" : !over && "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
      )}
    >
      <Folder size={11} className="shrink-0 text-accent-text/80" aria-hidden="true" />
      <span className="max-w-[140px] truncate">{crumb.label}</span>
    </button>
  );
}

export function FinderPathBar({
  loading,
  onRefresh,
  breadcrumbs,
  itemCount,
  selectedCount,
  statusError,
  statusNotice,
  canUndo,
  onNavigate,
  onDropOnCrumb,
  onUndo,
}: {
  loading: boolean;
  onRefresh: () => void;
  breadcrumbs: readonly FinderBreadcrumb[];
  itemCount: number;
  selectedCount: number;
  statusError: string;
  statusNotice: string;
  canUndo: boolean;
  onNavigate: (loc: FinderLocation) => void;
  onDropOnCrumb: (target: FinderBaseLocation, e: DragEvent) => void;
  onUndo: () => void;
}) {
  return (
    <footer className="flex h-8 touch:h-11 shrink-0 items-center justify-between gap-4 border-t border-edge bg-panel/85 px-3 text-[12px] tracking-[-0.01em] text-ink-tertiary">
      <nav aria-label={t("skillsFinder.breadcrumbAria")} className="flex min-w-0 items-center gap-0.5 overflow-hidden">
        {breadcrumbs.map((crumb, index) => (
          <span key={`${crumb.label}:${index}`} className="flex min-w-0 items-center gap-0.5">
            {index > 0 && <ChevronRight size={10} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />}
            <PathCrumb
              crumb={crumb}
              isLast={index === breadcrumbs.length - 1}
              onNavigate={onNavigate}
              onDrop={onDropOnCrumb}
            />
          </span>
        ))}
      </nav>

      <div className="flex min-w-0 max-w-full items-center gap-3">
        {statusError && <span role="alert" title={statusError} className="max-w-[260px] truncate text-danger">{statusError}</span>}
        {!statusError && statusNotice && (
          <span role="status" className="flex min-w-0 items-center gap-1.5 text-ink-secondary">
            <span title={statusNotice} className="max-w-[220px] truncate">{statusNotice}</span>
            {canUndo && (
              <button
                type="button"
                onClick={onUndo}
                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-accent-text hover:bg-ink/[0.06]"
              >
                <RotateCcw size={10} aria-hidden="true" />
                {t("common.undo")}
              </button>
            )}
          </span>
        )}
        <span className="shrink-0 tabular-nums text-ink-tertiary">
          {selectedCount > 1
            ? t("skillsFinder.selectedCount", { count: selectedCount })
            : itemCount === 1
              ? t("skillsFinder.itemOne")
              : t("skillsFinder.itemCount", { count: itemCount })}
        </span>
        <button
          type="button"
          disabled={loading}
          aria-label={t("skillsFinder.refresh")}
          title={t("skillsFinder.refresh")}
          onClick={onRefresh}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-40 touch:size-10"
        >
          <RefreshCw size={14} className={cn(loading && "motion-safe:animate-spin")} aria-hidden="true" />
        </button>
      </div>
    </footer>
  );
}
