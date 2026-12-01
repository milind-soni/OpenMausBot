import { useRef } from "react";
import { CreditCard, LifeBuoy, Megaphone } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { meterBand, type MeterBand } from "@/lib/usage-meter";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { useAnnouncements } from "./announcements/use-announcements";
import { ELEVATED_OPEN } from "./elevated";
import { SIMPLE_TOP_BUTTON } from "./SidebarSimpleTop";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";
import { helpMenuItems, simpleUpdateTop, useHelpActions, usePlanEntry, useSessionState, useUpdateEntry } from "./SidebarProfileMenu";

/** Simple's round elevated buttons, or Advanced's quiet square ones beside its Apps button. */
export type ShortcutLook = "simple" | "advanced";

const ADVANCED_BUTTON = "relative flex size-9 shrink-0 items-center justify-center rounded-xl text-ink-secondary transition-colors hover:bg-raised/50 hover:text-ink aria-expanded:bg-raised aria-expanded:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

function buttonClass(look: ShortcutLook, active = false, open = false): string {
  if (look === "simple") return cn(SIMPLE_TOP_BUTTON, "relative", open && ELEVATED_OPEN, active && "text-accent");
  return cn(ADVANCED_BUTTON, open && "bg-raised text-ink", active && "bg-raised text-accent hover:bg-raised hover:text-accent");
}

const DIAL = 36;
const DIAL_STROKE = 2;
const DIAL_RADIUS = (DIAL - DIAL_STROKE) / 2;
const DIAL_LENGTH = 2 * Math.PI * DIAL_RADIUS;
const DIAL_INK: Record<MeterBand, string> = { ok: "text-success", near: "text-warning", full: "text-danger" };

/** The ring round the Plan & billing button: the plan's use, drawn clockwise from the top. */
export function UsageDial({ percent }: { percent: number }) {
  const used = Math.max(0, Math.min(100, percent));
  const band = meterBand(used);
  const middle = DIAL / 2;
  return (
    <svg aria-hidden="true" data-usage-dial={band} width={DIAL} height={DIAL} viewBox={`0 0 ${DIAL} ${DIAL}`}
      className={cn("pointer-events-none absolute inset-0 size-full", DIAL_INK[band])}>
      <circle cx={middle} cy={middle} r={DIAL_RADIUS} fill="none" stroke="var(--color-ink)" strokeWidth={DIAL_STROKE} opacity={0.1} />
      {used > 0 && <circle cx={middle} cy={middle} r={DIAL_RADIUS} fill="none" stroke="currentColor" strokeWidth={DIAL_STROKE} strokeLinecap="round"
        strokeDasharray={`${Math.max(1.5, (DIAL_LENGTH * used) / 100)} ${DIAL_LENGTH}`} transform={`rotate(-90 ${middle} ${middle})`} />}
    </svg>
  );
}

function PlanButton({ look }: { look: ShortcutLook }) {
  const plan = usePlanEntry(useSessionState());
  const open = useStoreSelector((state) => state.appSettingsOpen && state.appSettingsSection === "plan");
  if (!plan) return null;
  const label = plan.line ? `${t("settings.page.plan")} · ${plan.line}` : t("settings.page.plan");
  return (
    <button type="button" data-sidebar-shortcut="plan" aria-label={label} title={label} aria-pressed={open} onClick={plan.open} className={buttonClass(look, open)}>
      <CreditCard size={16} aria-hidden="true" />
      {plan.percent !== null && <UsageDial percent={plan.percent} />}
    </button>
  );
}

function NewsButton({ look }: { look: ShortcutLook }) {
  const news = useAnnouncements();
  const active = useStoreSelector((state) => state.activeView === "announcements");
  const dispatch = useStoreDispatch();
  const label = news.unread ? `${t("announcements.title")} · ${t("announcements.new")}` : t("announcements.title");
  return (
    <button type="button" data-sidebar-shortcut="announcements" aria-label={label} title={label} aria-pressed={active}
      onClick={() => dispatch({ type: "showAnnouncements" })} className={buttonClass(look, active)}>
      <Megaphone size={16} aria-hidden="true" />
      {news.unread && <span aria-hidden="true" data-shortcut-dot="" className={cn("absolute size-2 rounded-full bg-danger ring-2", look === "simple" ? "end-0 top-0 ring-panel" : "end-1.5 top-1.5 ring-app")} />}
    </button>
  );
}

function HelpButton({ look, vertical }: { look: ShortcutLook; vertical: boolean }) {
  const cloudHome = useStoreSelector((state) => state.config?.cloudHome === true);
  const update = useUpdateEntry(cloudHome);
  const trigger = useRef<HTMLSpanElement>(null);
  const help = useHelpActions(() => trigger.current?.closest("button")?.focus());
  // A ready or failed update is raised to the account menu's top row, so Help doesn't offer it twice.
  const items = helpMenuItems({ update: update && !simpleUpdateTop(update) ? update.item : null, ...help.actions });
  const label = t("sidebar.menu.helpShort");
  return (
    <>
      <SidebarPopoverMenu
        items={items}
        ariaLabel={label}
        align={vertical ? "start" : "end"}
        triggerClassName={cn("shrink-0", look === "simple" ? "rounded-full" : "rounded-xl")}
        triggerTitle={label}
        renderTrigger={({ open }) => (
          <span ref={trigger} data-sidebar-shortcut="help" className={buttonClass(look, false, open)}>
            <LifeBuoy size={16} aria-hidden="true" />
          </span>
        )}
      />
      {help.dialog}
    </>
  );
}

/** Plan & billing (its dial shows the plan's use), Announcements and Help: the sidebar's own buttons beside the account,
 * which the account menu then leaves out. */
export function SidebarShortcuts({ look, vertical = false }: { look: ShortcutLook; vertical?: boolean }) {
  return (
    <div data-sidebar-shortcuts={look} className={cn("flex shrink-0 items-center", vertical ? "flex-col gap-2" : look === "simple" ? "gap-1.5" : "gap-0.5")}>
      <PlanButton look={look} />
      <NewsButton look={look} />
      <HelpButton look={look} vertical={vertical} />
    </div>
  );
}
