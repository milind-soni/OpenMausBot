import { ArrowLeft, ArrowUp, ChevronLeft, ChevronRight, LayoutGrid, List, PanelRight, Plus, RefreshCw, Search } from "lucide-react";
import type { MouseEvent, RefObject } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { Select } from "../Select";
import type { FinderBreadcrumb, FinderViewMode } from "./finder-model";

export function FinderToolbar({
  canBack,
  canForward,
  canUp,
  breadcrumbs,
  departments,
  bots,
  narrowLocationValue,
  query,
  searchRef,
  viewMode,
  inspectorOpen,
  loading,
  onBackToChat,
  onGoBack,
  onGoForward,
  onGoUp,
  onNarrowLocationChange,
  onQueryChange,
  onViewChange,
  onToggleInspector,
  onRefresh,
  onOpenAddMenu,
}: {
  canBack: boolean;
  canForward: boolean;
  canUp: boolean;
  breadcrumbs: readonly FinderBreadcrumb[];
  departments: readonly string[];
  bots: readonly Bot[];
  narrowLocationValue: string;
  query: string;
  searchRef: RefObject<HTMLInputElement | null>;
  viewMode: FinderViewMode;
  inspectorOpen: boolean;
  loading: boolean;
  onBackToChat: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoUp: () => void;
  onNarrowLocationChange: (val: string) => void;
  onQueryChange: (val: string) => void;
  onViewChange: (mode: FinderViewMode) => void;
  onToggleInspector: () => void;
  onRefresh: () => void;
  onOpenAddMenu: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const currentTitle = breadcrumbs[breadcrumbs.length - 1]?.label ?? t("skillsFinder.title");

  return (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-edge bg-panel/80 px-3">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onBackToChat}
          aria-label={t("automations.back")}
          title={t("automations.back")}
          className="flex size-7 shrink-0 items-center justify-center rounded-[6px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
        >
          <ArrowLeft size={15} aria-hidden="true" />
        </button>

        <div className="flex items-center rounded-[6px] bg-inset/70 p-0.5">
          <button
            type="button"
            disabled={!canBack}
            onClick={onGoBack}
            aria-label={t("skillsFinder.nav.back")}
            title={t("skillsFinder.nav.back")}
            className="flex size-6 items-center justify-center rounded-[4px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30"
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={!canForward}
            onClick={onGoForward}
            aria-label={t("skillsFinder.nav.forward")}
            title={t("skillsFinder.nav.forward")}
            className="flex size-6 items-center justify-center rounded-[4px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30"
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          disabled={!canUp}
          onClick={onGoUp}
          aria-label={t("skillsFinder.nav.up")}
          title={t("skillsFinder.nav.up")}
          className="flex size-7 shrink-0 items-center justify-center rounded-[6px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30"
        >
          <ArrowUp size={14} aria-hidden="true" />
        </button>

        <h1 className="truncate ps-1 text-[15px] font-semibold tracking-[-0.015em] text-ink">
          {currentTitle}
        </h1>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <div className="md:hidden">
          <Select
            size="sm"
            aria-label={t("skillsFinder.sidebarAria")}
            value={narrowLocationValue}
            onChange={(e) => onNarrowLocationChange(e.target.value)}
          >
            <option value="all-bots">{t("skillsFinder.allBots")}</option>
            <option value="root">{t("skillsFinder.allFolders")}</option>
            {departments.map((d) => <option key={d} value={`dept:${d}`}>{d}</option>)}
            {bots.map((b) => <option key={b.id} value={`bot:${b.id}`}>{b.name}</option>)}
          </Select>
        </div>

        <div role="group" aria-label={t("skillsFinder.viewMode")} className="flex items-center rounded-[6px] border border-hairline/70 bg-inset p-0.5">
          <button
            type="button"
            data-finder-view="list"
            aria-pressed={viewMode === "list"}
            aria-label={t("skillsFinder.view.list")}
            title={t("skillsFinder.view.list")}
            onClick={() => onViewChange("list")}
            className={cn("flex h-6 w-7 items-center justify-center rounded-[4px]", viewMode === "list" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
          >
            <List size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            data-finder-view="icons"
            aria-pressed={viewMode === "icons"}
            aria-label={t("skillsFinder.view.icons")}
            title={t("skillsFinder.view.icons")}
            onClick={() => onViewChange("icons")}
            className={cn("flex h-6 w-7 items-center justify-center rounded-[4px]", viewMode === "icons" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
          >
            <LayoutGrid size={14} aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          aria-pressed={inspectorOpen}
          aria-label={t("skillsFinder.toggleInspector")}
          title={t("skillsFinder.toggleInspector")}
          onClick={onToggleInspector}
          className={cn("flex size-7 items-center justify-center rounded-[6px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink", inspectorOpen && "bg-raised text-ink")}
        >
          <PanelRight size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          disabled={loading}
          aria-label={t("skillsFinder.refresh")}
          title={t("skillsFinder.refresh")}
          onClick={onRefresh}
          className="flex size-7 items-center justify-center rounded-[6px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-40"
        >
          <RefreshCw size={14} className={cn(loading && "animate-spin")} aria-hidden="true" />
        </button>

        <button
          type="button"
          data-finder-add
          onClick={onOpenAddMenu}
          aria-label={t("skillsFinder.addMenu")}
          className="flex h-7 items-center gap-1 rounded-[6px] border border-hairline/70 bg-card px-2.5 text-[12px] font-medium text-ink hover:bg-ink/[0.06]"
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t("common.add")}</span>
        </button>

        <label className="ms-1 flex h-7 w-40 items-center gap-1.5 rounded-[6px] border border-hairline/70 bg-inset px-2 focus-within:border-focus max-sm:w-28">
          <Search size={13} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
          <input
            ref={searchRef}
            dir="auto"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t("skillsFinder.searchPlaceholder")}
            aria-label={t("skillsFinder.searchPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-tertiary"
          />
        </label>
      </div>
    </header>
  );
}
