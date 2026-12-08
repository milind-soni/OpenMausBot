import { useEffect, useState, type Dispatch } from "react";
import { CreditCard, LifeBuoy, Megaphone, UsersRound } from "lucide-react";

import { FEEDBACK_URL, HELP_CENTER_URL, RELEASES_URL, openExternalLink } from "@/lib/app-links";
import { useChromeRail } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { meterBand, type MeterBand } from "@/lib/usage-meter";
import { initialState, StoreContext, type Action } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { useAnnouncements } from "./announcements/use-announcements";
import { useDesktopCapabilities, windowFramed } from "./DesktopCapabilities";
import { AboutDialog } from "./lazy-views";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { helpMenuItems, simpleUpdateTop, usePlanEntry, useSessionState, useUpdateEntry, type PlanEntry } from "./SidebarProfileMenu";

const RAIL_BUTTON = "relative flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

const DIAL_STROKE = 2;
// Quiet ink while there is room; colour only once the plan nears its limit.
const DIAL_INK: Record<MeterBand, string> = { ok: "text-ink-tertiary", near: "text-warning", full: "text-danger" };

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

interface FootView {
  plan: PlanEntry | null;
  unread: boolean;
  help: SidebarMenuItem[];
  onHelpOpen?: (open: boolean) => void;
  act: (action: RailAction) => void;
  /** In the window frame's top bar: that bar's button look, in a row. */
  bar?: string;
}

function FootButtons({ view }: { view: FootView }) {
  const { plan, unread, help, act, bar } = view;
  const buttonClass = (open = false) => (bar ? cn(bar, "relative", open && "bg-ink/[0.07] text-ink") : cn(RAIL_BUTTON, open && "bg-ink/[0.06] text-ink"));
  const icon = bar ? 15 : 16;
  const planLabel = plan?.line ? `${t("settings.page.plan")} · ${plan.line}` : t("settings.page.plan");
  const newsLabel = unread ? `${t("announcements.title")} · ${t("announcements.new")}` : t("announcements.title");
  const helpLabel = t("sidebar.menu.helpShort");
  const mapLabel = t("sidebar.nav.teamMap");
  return (
    <div data-rail-shortcuts="" className={bar ? "flex shrink-0 items-center gap-0.5 [--rail-surface:var(--color-frame)]" : "flex shrink-0 flex-col items-center gap-2"}>
      <button type="button" data-sidebar-shortcut="team-map" aria-label={mapLabel} title={mapLabel} onClick={() => act("team-map")} className={buttonClass()}>
        <UsersRound size={icon} aria-hidden="true" />
      </button>
      {plan && <button type="button" data-sidebar-shortcut="plan" aria-label={planLabel} title={planLabel} onClick={() => act("plan")} className={buttonClass()}>
        <CreditCard size={icon} aria-hidden="true" />
        {plan.percent !== null && <UsageDial percent={plan.percent} size={bar ? 22 : 28} />}
      </button>}
      <button type="button" data-sidebar-shortcut="announcements" aria-label={newsLabel} title={newsLabel} onClick={() => act("announcements")} className={buttonClass()}>
        <Megaphone size={icon} aria-hidden="true" />
        {unread && <span aria-hidden="true" data-shortcut-dot="" className="absolute end-0.5 top-0.5 size-2 rounded-full bg-accent ring-2 ring-(--rail-surface)" />}
      </button>
      <SidebarPopoverMenu
        items={help}
        ariaLabel={helpLabel}
        onOpenChange={view.onHelpOpen}
        placement={bar ? "below" : "above"}
        align={bar ? "end" : "start"}
        triggerClassName={bar ? "shrink-0 rounded-md" : "shrink-0 rounded-lg"}
        triggerTitle={helpLabel}
        renderTrigger={({ open }) => (
          <span data-sidebar-shortcut="help" className={buttonClass(open)}>
            <LifeBuoy size={icon} aria-hidden="true" />
          </span>
        )}
      />
    </div>
  );
}

/** What the foot asks the page beside it to open; main accepts only these (RAIL_ACTIONS, electron/chrome-rail.mjs). */
type RailAction = "team-map" | "plan" | "announcements" | "shortcuts" | "about";
const railAct = (action: RailAction) => void window.ogb?.rail?.act?.(action)?.catch(() => {});

/** The window rail's foot, on the rail's own page: what it opens, it asks the page beside it to open (RailFootRelay), and
 * that page says when it has news. The rail's page has no store of its own; the plan comes from this desktop's account. */
export function RailFoot({ onMenu }: { onMenu: (open: boolean) => void }) {
  const value = { state: initialState, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return <StoreContext.Provider value={value}><RailFootButtons onMenu={onMenu} /></StoreContext.Provider>;
}

function RailFootButtons({ onMenu }: { onMenu: (open: boolean) => void }) {
  const plan = usePlanEntry(useSessionState());
  // Null until the page beside says it can open what these buttons ask for (RailFootRelay): none on an older Cloud's
  // page, or before a page is past its sign-in. That page's own account menu keeps them meanwhile.
  const [unread, setUnread] = useState<boolean | null>(null);
  useEffect(() => window.ogb?.rail?.onUnread?.(setUnread), []);
  useEffect(() => { if (unread === null) onMenu(false); }, [unread, onMenu]);
  const entry = useUpdateEntry(false);
  // A ready or failed update is raised to the account menu's top row, so Help doesn't offer it twice.
  const update = entry && !simpleUpdateTop(entry) ? entry.item : null;
  const help = helpMenuItems({ update,
    onShortcuts: () => railAct("shortcuts"),
    onAbout: () => railAct("about"),
    onHelp: () => void openExternalLink(HELP_CENTER_URL),
    onFeedback: () => void openExternalLink(FEEDBACK_URL),
    onWhatsNew: () => void openExternalLink(RELEASES_URL),
  });
  return unread === null ? null : <FootButtons view={{ plan, unread, help, onHelpOpen: onMenu, act: railAct }} />;
}

/** On the page beside the window's rail: opens what the rail's foot asks for, and tells the rail when there is news. */
export function RailFootRelay() {
  const dispatch = useStoreDispatch(), inBar = useFootInBar();
  const { unread } = useAnnouncements();
  const [about, setAbout] = useState(false);
  useEffect(() => window.ogb?.rail?.onAct?.((action) => openOnPage(action, dispatch, setAbout)), [dispatch]);
  // Null while the window's top bar shows these entries (FrameBarShortcuts): the rail leaves its own out.
  useEffect(() => { void window.ogb?.rail?.setUnread?.(inBar ? null : unread)?.catch(() => {}); }, [unread, inBar]);
  return about ? <AboutDialog open onClose={() => setAbout(false)} /> : null;
}

/** Simple mode in a framed window: the foot's entries sit in the frame's top bar, beside Settings. */
export function useFootInBar(): boolean {
  const { capabilities } = useDesktopCapabilities();
  return !useAdvancedMode() && windowFramed(capabilities);
}

/** The window's rail lies on its side as tabs in the frame's top bar, where the place on screen is named: Simple mode in a
 * framed window that has a rail, on an app that can put it there. */
export function useRailOnTop(): boolean {
  const inBar = useFootInBar();
  return useChromeRail()?.available === true && inBar && typeof window.ogb?.rail?.top === "function";
}

function openOnPage(action: RailAction, dispatch: Dispatch<Action>, about: (open: boolean) => void) {
  if (action === "team-map") dispatch({ type: "showTeamMap" });
  else if (action === "plan") dispatch({ type: "toggleAppSettings", open: true, section: "plan" });
  else if (action === "announcements") dispatch({ type: "showAnnouncements" });
  else if (action === "shortcuts") dispatch({ type: "toggleShortcuts", open: true });
  else about(true);
}

/** The foot's entries in the window frame's top bar, on the page itself, which opens them directly. */
export function FrameBarShortcuts({ bar }: { bar: string }) {
  const dispatch = useStoreDispatch();
  const plan = usePlanEntry(useSessionState());
  const { unread } = useAnnouncements();
  const [about, setAbout] = useState(false);
  const entry = useUpdateEntry(useStoreSelector((state) => state.config?.cloudHome === true));
  const act = (action: RailAction) => openOnPage(action, dispatch, setAbout);
  const help = helpMenuItems({ update: entry && !simpleUpdateTop(entry) ? entry.item : null,
    onShortcuts: () => act("shortcuts"),
    onAbout: () => act("about"),
    onHelp: () => void openExternalLink(HELP_CENTER_URL),
    onFeedback: () => void openExternalLink(FEEDBACK_URL),
    onWhatsNew: () => void openExternalLink(RELEASES_URL),
  });
  return <><FootButtons view={{ plan, unread, help, act, bar }} />{about && <AboutDialog open onClose={() => setAbout(false)} />}</>;
}
