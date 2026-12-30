import { Maximize2, Minimize2, ChevronLeft, ChevronRight, LayoutGrid, List, PanelRight, Plus, Search, X } from "lucide-react";
import type { MouseEvent, RefObject } from "react";

import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/send-key";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useCaptionChrome } from "../DesktopCapabilities";
import { Select } from "../Select";
import type { FinderBreadcrumb, FinderViewMode } from "./finder-model";

export function FinderToolbar({
  expanded,
  onClose,
  onToggleExpanded,
  onShowInspector,
  canBack,
  canForward,
  breadcrumbs,
  departments,
  bots,
  narrowLocationValue,
  query,
  searchRef,
  viewMode,
  onGoBack,
  onGoForward,
  onNarrowLocationChange,
  onQueryChange,
  onViewChange,
  onOpenAddMenu,
}: {
  expanded: boolean;
  onClose: () => void;
  onToggleExpanded: () => void;
  onShowInspector?: () => void;
  canBack: boolean;
  canForward: boolean;
  breadcrumbs: readonly FinderBreadcrumb[];
  departments: readonly string[];
  bots: readonly Bot[];
  narrowLocationValue: string;
  query: string;
  searchRef: RefObject<HTMLInputElement | null>;
  viewMode: FinderViewMode;
  onGoBack: () => void;
  onGoForward: () => void;
  onNarrowLocationChange: (val: string) => void;
  onQueryChange: (val: string) => void;
  onViewChange: (mode: FinderViewMode) => void;
  onOpenAddMenu: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { dragProps } = useCaptionChrome();
  const resizeLabel = expanded ? t("window.restore") : t("window.maximize");
  const Resize = expanded ? Minimize2 : Maximize2;
  const currentTitle = breadcrumbs[breadcrumbs.length - 1]?.label ?? t("skillsFinder.title");

  return (
    <header {...dragProps} className="flex min-h-[52px] shrink-0 items-center justify-between gap-3 border-b border-edge bg-panel/80 px-3 py-2 @max-3xl/finder:flex-col @max-3xl/finder:items-stretch @max-3xl/finder:gap-2 max-md:pt-3">
      <div className="flex min-w-0 items-center gap-2 max-md:gap-1">
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          title={t("common.close")}
          className="flex size-7 touch:size-10 shrink-0 items-center justify-center rounded-[6px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
        >
          <X size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          aria-label={resizeLabel}
          title={resizeLabel}
          onClick={onToggleExpanded}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:size-10 max-md:hidden"
        >
          <Resize size={16} aria-hidden="true" />
        </button>
        {canBack && (
          <button type="button" onClick={onGoBack} aria-label={t("skillsFinder.nav.back")} title={t("skillsFinder.nav.back")}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:size-10">
            <ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" />
          </button>
        )}
        {canForward && (
          <button type="button" onClick={onGoForward} aria-label={t("skillsFinder.nav.forward")} title={t("skillsFinder.nav.forward")}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:size-10">
            <ChevronRight size={16} aria-hidden="true" className="rtl:-scale-x-100" />
          </button>
        )}

        <div className="min-w-0 flex-1 md:hidden">
          <Select
            className="w-full"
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

        <h1 title={currentTitle} className="max-md:sr-only truncate ps-1 text-[15px] font-semibold tracking-[-0.015em] text-ink">
          {currentTitle}
        </h1>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 @max-3xl/finder:gap-1">
        <div role="group" aria-label={t("skillsFinder.viewMode")} className="flex items-center rounded-[6px] border border-hairline/70 bg-inset p-0.5">
          <button
            type="button"
            data-finder-view="list"
            aria-pressed={viewMode === "list"}
            aria-label={t("skillsFinder.view.list")}
            title={t("skillsFinder.view.list")}
            onClick={() => onViewChange("list")}
            className={cn("flex h-6 w-7 touch:size-10 items-center justify-center rounded-[4px]", viewMode === "list" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
          >
            <List size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            data-finder-view="icons"
            aria-pressed={viewMode === "icons"}
            aria-label={t("skillsFinder.view.icons")}
            title={t("skillsFinder.view.icons")}
            onClick={() => onViewChange("icons")}
            className={cn("flex h-6 w-7 touch:size-10 items-center justify-center rounded-[4px]", viewMode === "icons" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
          >
            <LayoutGrid size={16} aria-hidden="true" />
          </button>
        </div>

        {onShowInspector && (
          <button
            type="button"
            aria-label={t("skillsFinder.toggleInspector")}
            title={t("skillsFinder.toggleInspector")}
            onClick={onShowInspector}
            className="flex size-7 shrink-0 touch:size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
          >
            <PanelRight size={16} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          data-finder-add
          onClick={onOpenAddMenu}
          aria-label={t("skillsFinder.addMenu")}
          title={t("skillsFinder.addMenu")}
          className="flex h-7 items-center justify-center gap-1 touch:min-h-10 touch:min-w-10 @max-lg/finder:px-1 rounded-[6px] border border-hairline/70 bg-card px-2.5 text-[12px] font-medium text-ink hover:bg-ink/[0.06]"
        >
          <Plus size={16} aria-hidden="true" />
          <span className="@max-lg/finder:sr-only">{t("common.add")}</span>
        </button>

        <div className="ms-1 flex h-7 w-40 min-w-0 items-center gap-1.5 rounded-[6px] border border-hairline/70 bg-inset px-2 focus-within:border-focus touch:h-10 @max-3xl/finder:ms-0 @max-3xl/finder:min-w-0 @max-3xl/finder:flex-auto">
          <Search size={16} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
          <input
            ref={searchRef}
            dir={query ? "auto" : undefined}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query) return;
              event.stopPropagation();
              if (imeComposing(event.nativeEvent)) return;
              event.preventDefault();
              onQueryChange("");
            }}
            placeholder={t("skillsFinder.searchPlaceholder")}
            aria-label={t("skillsFinder.searchPlaceholder")}
            className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-tertiary"
          />
          {query && <button type="button" aria-label={t("sidebar.searchClear")} onClick={() => { onQueryChange(""); searchRef.current?.focus(); }}
            className="flex size-6 touch:size-10 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
            <X size={14} aria-hidden="true" />
          </button>}
        </div>
      </div>
    </header>
  );
}
