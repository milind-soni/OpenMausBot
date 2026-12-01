import { useEffect, useRef, useState } from "react";
import { CreditCard, LifeBuoy, Megaphone } from "lucide-react";
import type { RailAction } from "../../electron/chrome-rail.mjs";

import { FEEDBACK_URL, HELP_CENTER_URL, RELEASES_URL, openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { railShown, usePlaces } from "@/lib/places";
import { meterBand, type MeterBand } from "@/lib/usage-meter";
import { initialState, StoreContext } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { useAnnouncements } from "./announcements/use-announcements";
import { ELEVATED_OPEN } from "./elevated";
import { AboutDialog } from "./lazy-views";
import { SIMPLE_TOP_BUTTON } from "./SidebarSimpleTop";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { helpMenuItems, simpleUpdateTop, useHelpActions, usePlanEntry, useSessionState, useUpdateEntry, type PlanEntry } from "./SidebarProfileMenu";

/** Simple's round elevated buttons, Advanced's quiet square ones beside its Apps button, or the window rail's small ones. */
export type ShortcutLook = "simple" | "advanced" | "rail";

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
const ADVANCED_BUTTON = `relative flex size-9 shrink-0 items-center justify-center rounded-xl text-ink-secondary transition-colors hover:bg-raised/50 hover:text-ink ${FOCUS}`;
const RAIL_BUTTON = `relative flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink ${FOCUS}`;

function buttonClass(look: ShortcutLook, active = false, open = false): string {
  if (look === "simple") return cn(SIMPLE_TOP_BUTTON, "relative", open && ELEVATED_OPEN, active && "text-accent");
  if (look === "rail") return cn(RAIL_BUTTON, open && "bg-ink/[0.06] text-ink");
  return cn(ADVANCED_BUTTON, open && "bg-raised text-ink", active && "bg-raised text-accent hover:bg-raised hover:text-accent");
}

const DIAL_STROKE = 2;
const DIAL_INK: Record<MeterBand, string> = { ok: "text-success", near: "text-warning", full: "text-danger" };

/** The ring round the Plan & billing button: the plan's use, drawn clockwise from the top. */
export function UsageDial({ percent, size = 36 }: { percent: number; size?: number }) {
  const used = Math.max(0, Math.min(100, percent));
  const band = meterBand(used);
  const middle = size / 2, radius = (size - DIAL_STROKE) / 2, length = 2 * Math.PI * radius;
  return (
    <svg aria-hidden="true" data-usage-dial={band} width={size} height={size} viewBox={`0 0 ${size} ${size}`}
      className={cn("pointer-events-none absolute inset-0 size-full", DIAL_INK[band])}>
      <circle cx={middle} cy={middle} r={radius} fill="none" stroke="var(--color-ink)" strokeWidth={DIAL_STROKE} opacity={0.1} />
      {used > 0 && <circle cx={middle} cy={middle} r={radius} fill="none" stroke="currentColor" strokeWidth={DIAL_STROKE} strokeLinecap="round"
        strokeDasharray={`${Math.max(1.5, (length * used) / 100)} ${length}`} transform={`rotate(-90 ${middle} ${middle})`} />}
    </svg>
  );
}

interface ShortcutsView {
  plan: (PlanEntry & { active: boolean }) | null;
  news: { unread: boolean; active: boolean; open: () => void };
  help: SidebarMenuItem[];
  onHelpOpen?: (open: boolean) => void;
}

const DOT_PLACE: Record<ShortcutLook, string> = { simple: "end-0 top-0 ring-panel", advanced: "end-1.5 top-1.5 ring-app", rail: "end-0.5 top-0.5 ring-(--rail-surface)" };

function ShortcutButtons({ look, vertical, view }: { look: ShortcutLook; vertical: boolean; view: ShortcutsView }) {
  const { plan, news, help } = view;
  const planLabel = plan?.line ? `${t("settings.page.plan")} · ${plan.line}` : t("settings.page.plan");
  const newsLabel = news.unread ? `${t("announcements.title")} · ${t("announcements.new")}` : t("announcements.title");
  const helpLabel = t("sidebar.menu.helpShort");
  return (
    <div data-sidebar-shortcuts={look} className={cn("flex shrink-0 items-center", vertical ? "flex-col gap-2" : look === "simple" ? "gap-1.5" : "gap-0.5")}>
      {plan && <button type="button" data-sidebar-shortcut="plan" aria-label={planLabel} title={planLabel} aria-pressed={plan.active} onClick={plan.open} className={buttonClass(look, plan.active)}>
        <CreditCard size={16} aria-hidden="true" />
        {plan.percent !== null && <UsageDial percent={plan.percent} size={look === "rail" ? 28 : 36} />}
      </button>}
      <button type="button" data-sidebar-shortcut="announcements" aria-label={newsLabel} title={newsLabel} aria-pressed={news.active} onClick={news.open} className={buttonClass(look, news.active)}>
        <Megaphone size={16} aria-hidden="true" />
        {news.unread && <span aria-hidden="true" data-shortcut-dot="" className={cn("absolute size-2 rounded-full bg-danger ring-2", DOT_PLACE[look])} />}
      </button>
      <SidebarPopoverMenu
        items={help}
        ariaLabel={helpLabel}
        align={vertical ? "start" : "end"}
        onOpenChange={view.onHelpOpen}
        triggerClassName={cn("shrink-0", look === "simple" ? "rounded-full" : look === "rail" ? "rounded-lg" : "rounded-xl")}
        triggerTitle={helpLabel}
        renderTrigger={({ open }) => (
          <span data-sidebar-shortcut="help" className={buttonClass(look, false, open)}>
            <LifeBuoy size={16} aria-hidden="true" />
          </span>
        )}
      />
    </div>
  );
}

/** A ready or failed update is raised to the account menu's top row, so Help doesn't offer it twice. */
function useHelpUpdate(cloudHome: boolean): SidebarMenuItem | null {
  const update = useUpdateEntry(cloudHome);
  return update && !simpleUpdateTop(update) ? update.item : null;
}

/** Plan & billing (its dial shows the plan's use), Announcements and Help in the sidebar's foot, where the window has no
 * rail beside the page to hold them (a browser, or a rail the person hid). The account menu leaves them out. */
export function SidebarShortcuts({ look, vertical = false }: { look: Exclude<ShortcutLook, "rail">; vertical?: boolean }) {
  return railShown(usePlaces()) ? null : <PageShortcuts look={look} vertical={vertical} />;
}

function PageShortcuts({ look, vertical }: { look: ShortcutLook; vertical: boolean }) {
  const { cloudHome, planOpen, newsOpen } = useStoreSelector((state) => ({ cloudHome: state.config?.cloudHome === true,
    planOpen: state.appSettingsOpen && state.appSettingsSection === "plan", newsOpen: state.activeView === "announcements" }), (a, b) => a.cloudHome === b.cloudHome && a.planOpen === b.planOpen && a.newsOpen === b.newsOpen);
  const dispatch = useStoreDispatch();
  const plan = usePlanEntry(useSessionState());
  const news = useAnnouncements();
  const trigger = useRef<HTMLDivElement>(null);
  const help = useHelpActions(() => trigger.current?.querySelector<HTMLElement>('[data-sidebar-shortcut="help"]')?.closest("button")?.focus());
  const update = useHelpUpdate(cloudHome);
  return (
    <div ref={trigger} className="contents">
      <ShortcutButtons look={look} vertical={vertical} view={{
        plan: plan && { ...plan, active: planOpen },
        news: { unread: news.unread, active: newsOpen, open: () => dispatch({ type: "showAnnouncements" }) },
        help: helpMenuItems({ update, ...help.actions }),
      }} />
      {help.dialog}
    </div>
  );
}

const railAct = (action: RailAction) => void window.ogb?.rail?.act?.(action)?.catch(() => {});

/** The window rail's foot, on the rail's own page: what it opens, it asks the page beside it to open (RailFootRelay), and
 * that page says when it has news. The rail's page has no store of its own; the plan comes from this desktop's account. */
export function RailFoot({ onMenu }: { onMenu: (open: boolean) => void }) {
  const value = { state: initialState, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return <StoreContext.Provider value={value}><RailFootButtons onMenu={onMenu} /></StoreContext.Provider>;
}

function RailFootButtons({ onMenu }: { onMenu: (open: boolean) => void }) {
  const plan = usePlanEntry(useSessionState());
  const [unread, setUnread] = useState(false);
  useEffect(() => window.ogb?.rail?.onUnread?.(setUnread), []);
  const update = useHelpUpdate(false);
  const help = helpMenuItems({ update,
    onShortcuts: () => railAct("shortcuts"),
    onAbout: () => railAct("about"),
    onHelp: () => void openExternalLink(HELP_CENTER_URL),
    onFeedback: () => void openExternalLink(FEEDBACK_URL),
    onWhatsNew: () => void openExternalLink(RELEASES_URL),
  });
  return <ShortcutButtons look="rail" vertical view={{
    plan: plan && { ...plan, open: () => railAct("plan"), active: false },
    news: { unread, active: false, open: () => railAct("announcements") },
    help,
    onHelpOpen: onMenu,
  }} />;
}

/** On the page beside the window's rail: opens what the rail's foot asks for, and tells the rail when there is news. */
export function RailFootRelay() {
  const dispatch = useStoreDispatch();
  const { unread } = useAnnouncements();
  const [about, setAbout] = useState(false);
  useEffect(() => window.ogb?.rail?.onAct?.((action) => {
    if (action === "plan") dispatch({ type: "toggleAppSettings", open: true, section: "plan" });
    else if (action === "announcements") dispatch({ type: "showAnnouncements" });
    else if (action === "shortcuts") dispatch({ type: "toggleShortcuts", open: true });
    else setAbout(true);
  }), [dispatch]);
  useEffect(() => { void window.ogb?.rail?.setUnread?.(unread)?.catch(() => {}); }, [unread]);
  return about ? <AboutDialog open onClose={() => setAbout(false)} /> : null;
}
