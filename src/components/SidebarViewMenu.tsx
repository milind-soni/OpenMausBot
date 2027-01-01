import { useEffect, useState, type ReactNode } from "react";
import { ArrowDownUp, Check, ChevronsDownUp, ChevronsUpDown, Eye, MessagesSquare, PanelLeft, PanelLeftOpen, RotateCcw, SlidersHorizontal, X } from "lucide-react";

import { setEdgePin } from "@/lib/edge-pull";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { isSidebarToggle } from "@/lib/keyboard-shortcuts";
import type { LocaleKey } from "@/locales";
import { setSidebarDensity, type SidebarDensity } from "@/lib/sidebar-preferences";
import { DEFAULT_SIDEBAR_VIEW, setSidebarView, sortSidebar, useSidebarView, type SidebarShow, type SidebarSort, type SidebarThreadSort } from "@/lib/sidebar-view";
import { useShowThreads } from "@/lib/thread-preferences";
import type { AppState, Bot, Group } from "@/state/store";

import { sidebarBotStatus, sidebarGroupActivityTasks } from "./SidebarBotActivity";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { UpdateIndicator } from "./UpdateIndicator";

type Layout = "comfortable" | "compact" | "icons" | "hidden";

const LAYOUT_LABEL = { comfortable: "sidebar.view.comfortable", compact: "sidebar.view.compact", icons: "sidebar.view.icons", hidden: "sidebar.view.hide" } satisfies Record<Layout, LocaleKey>;
const SORT_LABEL = { manual: "sidebar.view.sortManual", recent: "sidebar.view.sortRecent", name: "sidebar.view.sortName" } satisfies Record<SidebarSort, LocaleKey>;
const THREAD_SORT_LABEL = { recent: "sidebar.view.sortThreadsRecent", created: "sidebar.view.sortThreadsCreated", unread: "sidebar.view.sortThreadsUnread" } satisfies Record<SidebarThreadSort, LocaleKey>;
const SHOW_LABEL = { all: "sidebar.view.all", working: "sidebar.view.working", waiting: "sidebar.view.waiting" } satisfies Record<SidebarShow, LocaleKey>;

export function useSidebarToggleKey(enabled: boolean, toggle: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => { if (isSidebarToggle(event)) { event.preventDefault(); toggle(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, toggle]);
}

/** What the sidebar lists and in what order. The avatar column has nowhere to say it is filtered, so it lists everything. */
export function useSidebarViewing(state: Pick<AppState, "bots" | "pendingQueued">, icons: boolean, query: string) {
  const view = useSidebarView();
  const [picked, setShow] = useState<SidebarShow>("all");
  const show: SidebarShow = icons ? "all" : picked;
  const botShows = (bot: Bot) => sidebarBotStatus(bot, state.pendingQueued)[show === "working" ? "working" : "waiting"];
  const roomShows = (group: Group) => {
    const tasks = sidebarGroupActivityTasks(group, state.bots, state.pendingQueued);
    return show === "working"
      ? Boolean(group.busyBotId || group.working) || tasks.some((task) => task.busy)
      : tasks.some((task) => task.activity === "waiting-on-you");
  };
  return {
    view,
    show,
    setShow,
    filtering: show !== "all",
    /** Non-empty while the list is cut down by a search or a filter. */
    narrowed: query || (show === "all" ? "" : show),
    bots: <T extends Bot>(list: readonly T[]): T[] => sortSidebar(show === "all" ? [...list] : list.filter(botShows), view.sort, (bot) => bot.name),
    rooms: (list: Group[]): Group[] => sortSidebar(show === "all" ? list : list.filter(roomShows), view.sort, groupDisplayName),
  };
}

export type SidebarViewing = ReturnType<typeof useSidebarViewing>;

const choice = (key: string, label: string, checked: boolean, onSelect: () => void, subtitle?: string): SidebarMenuItem =>
  ({ key, label, subtitle, checked, onSelect, trailing: checked ? <Check size={14} aria-hidden="true" className="shrink-0" /> : null });

export function SidebarViewMenu({ viewing, density, focus, phone, canHide, forced, unread, sections, sectionIds, className, iconSize }: {
  viewing: SidebarViewing;
  density: SidebarDensity;
  /** Simple on a computer: the avatar column is the sidebar with Keep open off. */
  focus: boolean;
  phone: boolean;
  canHide: boolean;
  /** A narrow window holds the sidebar at the avatar column, so its row height is not a choice. */
  forced: boolean;
  unread: { open: boolean; toggle: () => void };
  sections: { interactive: boolean; foldAll: (ids: string[], folded: boolean) => void };
  sectionIds: string[];
  className: string;
  iconSize: number;
}) {
  const { view, show, setShow } = viewing;
  const showThreads = useShowThreads();
  const layout: Layout = density === "icons" ? "icons" : view.compact ? "compact" : "comfortable";
  const sizes: Layout[] = phone ? ["comfortable", "compact"] : forced ? ["icons"] : ["comfortable", "compact", "icons"];
  const layouts: Layout[] = canHide && !phone ? [...sizes, "hidden"] : sizes;
  const chooseLayout = (next: Layout) => {
    if (next === "hidden") return setSidebarView({ hidden: true });
    setSidebarView({ hidden: false, compact: next === "compact" });
    if (next === layout || phone) return;
    if (focus) setEdgePin("left", next !== "icons"); else setSidebarDensity(next === "icons" ? "icons" : "comfortable");
  };
  const chooseShow = (next: SidebarShow | "unread") => {
    if (unread.open !== (next === "unread")) unread.toggle();
    setShow(next === "unread" ? "all" : next);
  };
  const shownLabel = unread.open ? t("sidebar.unreadFilter.label") : t(SHOW_LABEL[show]);
  const items: SidebarMenuItem[] = [
    {
      key: "layout", label: t("sidebar.view.layout"), value: t(LAYOUT_LABEL[layout]), icon: <PanelLeft />, onSelect: () => {},
      submenu: layouts.map((name) => choice(`layout-${name}`, t(LAYOUT_LABEL[name]), layout === name, () => chooseLayout(name))),
    },
    {
      key: "sort", label: t("sidebar.view.sort"), value: t(SORT_LABEL[view.sort]), icon: <ArrowDownUp />, onSelect: () => {},
      submenu: (["manual", "recent", "name"] as const).map((sort) => choice(`sort-${sort}`, t(SORT_LABEL[sort]), view.sort === sort,
        () => setSidebarView({ sort }), sort === "manual" ? t("sidebar.view.sortManualNote") : undefined)),
    },
    // A bot's conversations are listed under it only with threads shown, in a list and not in the avatar column.
    ...(showThreads && density !== "icons" ? [{
      key: "threads", label: t("sidebar.view.sortThreads"), value: t(THREAD_SORT_LABEL[view.threads]), icon: <MessagesSquare />, onSelect: () => {},
      submenu: (["recent", "created", "unread"] as const).map((sort) => choice(`threads-${sort}`, t(THREAD_SORT_LABEL[sort]), view.threads === sort, () => setSidebarView({ threads: sort }))),
    }] : []),
    ...(density === "icons" ? [] : [{
      key: "show", label: t("sidebar.view.filter"), value: shownLabel, icon: <Eye />, onSelect: () => {},
      submenu: (["all", "unread", "working", "waiting"] as const).map((name) => choice(`show-${name}`,
        name === "unread" ? t("sidebar.unreadFilter.label") : t(SHOW_LABEL[name]),
        name === "unread" ? unread.open : !unread.open && show === name, () => chooseShow(name))),
    }]),
    { key: "collapse", label: t("sidebar.view.collapseAll"), icon: <ChevronsDownUp />, separatorBefore: true, disabled: !sections.interactive, onSelect: () => sections.foldAll(sectionIds, true) },
    { key: "expand", label: t("sidebar.view.expandAll"), icon: <ChevronsUpDown />, disabled: !sections.interactive, onSelect: () => sections.foldAll(sectionIds, false) },
    {
      key: "reset", label: t("sidebar.view.reset"), icon: <RotateCcw />, separatorBefore: true,
      onSelect: () => { chooseLayout("comfortable"); chooseShow("all"); setSidebarView(DEFAULT_SIDEBAR_VIEW); },
    },
  ];
  return (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={t("sidebar.view.label")}
      align="end"
      triggerClassName={className}
      triggerTitle={t("sidebar.view.label")}
      renderTrigger={() => <SlidersHorizontal size={iconSize} aria-hidden="true" data-sidebar-view-options="" />}
    />
  );
}

/** Says what the list is cut down to, with the way back, and says so when nothing matches. */
export function SidebarViewNotice({ viewing, empty }: { viewing: SidebarViewing; empty: boolean }) {
  if (!viewing.filtering) return null;
  const showAll = () => viewing.setShow("all");
  return (
    <>
      <button type="button" data-sidebar-view-filter={viewing.show} onClick={showAll} aria-label={`${t("sidebar.view.showing", { name: t(SHOW_LABEL[viewing.show]) })}. ${t("sidebar.unreadFilter.close")}`}
        className="flex w-full items-center gap-2 rounded-lg bg-raised px-2.5 py-1.5 text-start text-[13px] leading-[18px] text-ink outline-none hover:bg-raised-hover focus-visible:ring-2 focus-visible:ring-focus">
        <span className="min-w-0 flex-1 truncate">{t("sidebar.view.showing", { name: t(SHOW_LABEL[viewing.show]) })}</span>
        <X size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      </button>
      {empty && <div role="status" className="px-3 py-6 text-center text-[13px] leading-[18px] text-ink-secondary">{t(viewing.show === "working" ? "sidebar.view.noneWorking" : "sidebar.view.noneWaiting")}</div>}
    </>
  );
}

/** What stays of a hidden sidebar: the button that brings it back. */
/** What stays of a hidden sidebar: the way back, and what must be reachable without it (`children`: the live call). */
export function SidebarShowStrip({ children }: { children?: ReactNode }) {
  return (
    <div data-sidebar-hidden="" className="hidden flex-col items-center gap-2 pt-2 md:flex">
      <button type="button" aria-label={t("sidebar.view.show")} title={t("sidebar.view.show")} onClick={() => setSidebarView({ hidden: false })}
        className="flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        <PanelLeftOpen size={16} aria-hidden="true" />
      </button>
      <UpdateIndicator className="size-9" />
      {children}
    </div>
  );
}
