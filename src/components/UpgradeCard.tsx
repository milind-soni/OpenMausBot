import { use, useEffect, useState, type ReactNode } from "react";
import { Loader2, X } from "lucide-react";

import { useCloudPlanSnapshot } from "./CloudTrialNotice";
import { NoteLine, usageBridge, useUpgrade, type CloudPlanBridge, type UpgradeSource, type UpgradeUi } from "./CloudUsageMeter";
import { usePromptSwitches } from "@/lib/announcements";
import { CLOUD_UPGRADE_URL } from "@/lib/app-links";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import { LinkButton } from "./NoticeCard";
import { promotionsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { readRoomCardHidden, roomCardBusy, roomCardView } from "@/lib/room-card";
import { browserUpgradeCardView, chatLimitMoment, diskMoment, futureMarksPatch, rememberUpgradeCardHere, reportUpgradeCard, trialRunning, upgradeCardPatch, upgradeCardSource, upgradeCardView, voiceMoment, withUpgradeCardsHere, type LimitMoment,
  type UpgradeCardView as View } from "@/lib/upgrade-card";
import { meterPercent, readUsageCardDismissed, upgradePath, usageCardView, type CloudOfferPlan } from "@/lib/usage-meter";
import { api, type Bot, type Message } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

/** The plans on sale and what each includes, read once per page from main: null until it answers, where main says no prompt
 * to upgrade is shown here (an organization's desktop), and on an older app with no catalog, whose main also lets none of
 * the prompts' upgrades through; an empty list where the catalog couldn't be read. */
export function useCloudPlans(bridge: CloudPlanBridge | undefined): CloudOfferPlan[] | null {
  const [plans, setPlans] = useState<CloudOfferPlan[] | null>(null);
  useEffect(() => {
    if (!bridge?.plans) return;
    let active = true;
    void bridge.plans().then((list) => { if (active) setPlans(Array.isArray(list) ? list : null); }, () => { if (active) setPlans([]); });
    return () => { active = false; };
  }, [bridge]);
  return bridge?.plans ? plans : null;
}

/** The card as it looks: what just happened, what the next plan has for it and its price, one Upgrade, and a small ✕ that
 * hides this kind for a week. After an upgrade, its one line and Got it. Never a dialog: the chat stays usable under it. */
export function UpgradeCardView({ view, upgrade, upgraded, onDismiss, onDone, onOpened, children }: {
  view: View | null; upgrade: UpgradeUi; upgraded: boolean; onDismiss: () => void; onDone: () => void; /** In a browser: its Plan page opened. */ onOpened?: () => void; children?: ReactNode;
}) {
  if (!view && !upgraded) return <>{children}</>;
  return (
    <div className="pointer-events-none mx-5 mb-2 flex justify-center">
      <section aria-label={t("upgradeCard.label")} data-upgrade-card={upgraded ? "upgraded" : view!.kind}
        className="pointer-events-auto w-full max-w-[560px] rounded-xl border border-hairline/50 bg-card p-3 text-start text-ink shadow-sm">
        {upgraded ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1"><NoteLine note={upgrade.note} /></div>
            <button type="button" className="ui-button shrink-0 justify-center" onClick={onDone}>{t("roomCard.gotIt")}</button>
          </div>
        ) : (<>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium leading-5 text-ink">{view!.cause}</p>
              <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{[view!.offer, view!.price].filter(Boolean).join(" ")}</p>
              <p role="status" aria-live="polite" className="sr-only">{view!.cause} {view!.offer}</p>
            </div>
            <button type="button" onClick={onDismiss} aria-label={t("upgradeCard.dismiss")} title={t("upgradeCard.dismiss")} className="ui-icon-button -me-1 -mt-0.5 shrink-0"><X size={14} /></button>
          </div>
          {view!.url ? <div className="mt-2.5"><LinkButton url={view!.url} label={view!.action} className="ui-button ui-button-primary justify-center gap-1.5" onOpened={onOpened} /></div> : <button type="button" className="ui-button ui-button-primary mt-2.5 justify-center gap-1.5" disabled={upgrade.busy !== null} onClick={() => upgrade.onUpgrade(view!.tier)}>
            {upgrade.busy === "preview" && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
            {view!.action}
          </button>}
          {upgrade.note && <div className="mt-2"><NoteLine note={upgrade.note} /></div>}
        </>)}
        {children}
      </section>
    </div>
  );
}

/** Each kind's moment this page is showing a card for, so a card on screen stays once the record says "shown today". */
const showing = new Map<string, string>();
/** The one chat on screen that has the disk or voice card: both are the Cloud's, so two chats side by side don't both say it. */
let diskHolder: object | null = null;
/** Tests: start from a page that has shown nothing. */
export const forgetUpgradeCards = () => { showing.clear(); diskHolder = null; };
const SIDEBAR_DISK = '[data-cloud-room-card][data-room-cause="disk"]', SIDEBAR_STORAGE = '[data-cloud-usage-card] [data-meter="storage"]';
const sidebarShows = (selector: string): boolean => typeof document !== "undefined" && [...document.querySelectorAll<HTMLElement>(selector)].some((element) => element.checkVisibility?.() ?? true);
/** A card is on screen now: the Cloud popup's upgrade form waits. */
export const upgradeCardOnScreen = (): boolean => typeof document !== "undefined" && Boolean(document.querySelector?.("[data-upgrade-card]"));

/**
 * Over the message box of the person's own Cloud, in the desktop app: the chat just met one of the plan's limits (a message
 * waiting for memory, a task stopped for it or never started, no cloud desktop hours, Claude credit or voice left, a disk
 * nearly full), so it says
 * so once and names the next plan with the Admin's own numbers. Its Upgrade is the usual one (the preview, then the
 * person's confirmation); in a browser it opens the Plan page instead. Shown at most once a day per kind on this Cloud; its ✕ hides that kind for a week.
 */
export function UpgradeCardSlot({ bot, messages, show = true }: { bot: Pick<Bot, "id" | "busy">; messages: readonly Message[]; /** The chat is at its latest message. */ show?: boolean }) {
  const dispatch = useStoreDispatch(), viewer = use(PageViewerContext);
  const { config, anyBusy, elsewhere, trialCredit } = useStoreSelector((state) => ({ config: state.config,
    // In a browser only the AI list knows of a trial: its Claude credit, which a plan's would not be told from, so neither shows.
    trialCredit: (state.instances ?? []).some((instance) => instance.trialCredit === "active"), anyBusy: roomCardBusy(state.bots, state.config?.waitingForRoom),
    // A live call, the welcome and the tour have the screen: nothing is offered over them.
    elsewhere: Boolean(state.liveCall && state.liveCall.status !== "ended") || state.welcomeOpen || state.tourOpen }), sameFields);
  const switches = usePromptSwitches(config?.cloudHome === true);
  // Only a Cloud's own page asks main for the plan: this computer's chats meet none of a plan's limits.
  const teamHome = Boolean(config?.cloudHome && config.team);
  const bridge = config?.cloudHome === true && !teamHome ? usageBridge(true) : undefined;
  const snapshot = useCloudPlanSnapshot(bridge);
  const ownCloud = Boolean(bridge) && snapshot?.status === "paid";
  const usage = ownCloud ? snapshot?.usage ?? null : null;
  const trial = trialRunning(snapshot?.trial, usage, Date.now());
  // An app from before the catalog can't send these cards' upgrades either (its main knows none of their sources).
  const on = switches?.upgradeCards === true && promotionsEnabled(config) && Boolean(bridge?.plans) && !trial && !elsewhere && Boolean(usage) && upgradePath(usage!) === "app";
  // A browser has no app to read the plan or to change it: what the Cloud knows of its plan decides, and the Plan page sells.
  // Only for who may change this Cloud: never a guest, or a device that was only let in to chat.
  const inBrowser = viewer?.canSave === true && config?.cloudHome === true && !teamHome && !window.ogb && switches?.upgradeCards === true && promotionsEnabled(config) && !elsewhere;
  const plans = useCloudPlans(on ? bridge : undefined);
  const [token] = useState<object>(() => ({}));
  const [, tick] = useState(0);
  const now = Date.now();
  const [upgraded, setUpgraded] = useState<string | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  // The card whose Upgrade was pressed: its confirmation carries that card's source though the card has left the screen.
  const [pressed, setPressed] = useState<UpgradeSource>("app_usage");
  const saved = config?.onboarding, record = withUpgradeCardsHere(saved);
  const moment = !on && !inBrowser ? null : chatLimitMoment(messages, { now, busy: Boolean(bot.busy), waitingForRoom: config?.waitingForRoom === true, shownWait: showing.get("wait") });
  // Without one in this chat, a limit of the whole Cloud: each judged by itself, so a disk card at rest never holds back voice's.
  const moments = moment ? [moment] : on && (diskHolder === null || diskHolder === token) ? [diskMoment(usage), voiceMoment(usage)].filter((standing) => standing !== null) : [];
  useEffect(() => () => { if (diskHolder === token) diskHolder = null; }, []);
  // A mark a clock that was ahead dated after now is dated now, once, so its rest ends when its rule says.
  const repair = on ? futureMarksPatch(saved, now) : null;
  useEffect(() => {
    if (repair) void api("/api/config", { method: "PUT", body: JSON.stringify(futureMarksPatch(saved, Date.now())) }).then((next) => dispatch({ type: "configStatus", config: next })).catch(() => {});
  }, [Boolean(repair)]);
  useEffect(() => {
    if (moment?.dueAt === undefined) return;
    const timer = setTimeout(() => tick((count) => count + 1), Math.max(0, moment.dueAt - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [moment?.key, moment?.dueAt]);
  const room = snapshot?.status === "paid" ? snapshot.room ?? null : null;
  const usageHidden = readUsageCardDismissed(), usageCard = usageCardView({ usage, teamHome, dismissed: usageHidden });
  const roomCard = roomCardView({ room, usage, busy: anyBusy, hidden: readRoomCardHidden(), teamHome, usageCardShown: Boolean(usageCard) });
  // Full, the limit is met: the chat says so itself, whatever the sidebar says. Short of it, one of the two is enough.
  const diskFull = usage?.meters.some((meter) => meter.kind === "storage" && meterPercent(meter) >= 100) === true;
  const viewOf = (moment: LimitMoment): View | null => inBrowser
    ? browserUpgradeCardView({ on: true, plan: config?.cloudPlan, moment, record, now, trial: trialCredit, url: CLOUD_UPGRADE_URL, showing: showing.get(moment.kind) ?? null })
    : upgradeCardView({ on, ownCloud, usage, plans, room, moment, record, now, trial, showing: showing.get(moment.kind) ?? null,
      // The disk card stands down only for what the sidebar has on screen now (it is folded away in the icon rail and at phone
      // width), or what the person hid there this period.
      sidebar: moment.kind === "disk" ? { room: !diskFull && sidebarShows(SIDEBAR_DISK) ? "disk" : null, meters: !diskFull && sidebarShows(SIDEBAR_STORAGE) ? ["storage"] : [],
        usageHidden: Boolean(usage && usageHidden?.startsWith(`${usage.resetsAt}:`)) } : { room: roomCard?.kind ?? null, meters: usageCard?.meters.map((meter) => meter.kind) ?? [] } });
  const found = moments.map(viewOf).find((view) => view !== null) ?? null;
  const view = show && found && gone !== found.key ? found : null;
  // Once the plan has changed, this moment's card has done its work: Got it leaves nothing behind.
  const upgrade = useUpgrade(bridge, usage, view ? upgradeCardSource(view.kind) : pressed, (tier) => { setUpgraded(tier); if (view) setGone(view.key); });
  const mark = (kind: View["kind"], as: "s" | "x") => {
    const at = Date.now(), patch = upgradeCardPatch(saved, kind, as, at);
    rememberUpgradeCardHere(kind, as, at);
    if (patch) void api("/api/config", { method: "PUT", body: JSON.stringify(patch) }).then((next) => dispatch({ type: "configStatus", config: next })).catch(() => {});
  };
  const shownKey = view ? `${view.kind}:${view.key}` : null;
  useEffect(() => {
    if (!view) return;
    if (view.kind === "voice") diskHolder = token;
    if (view.kind === "disk") {
      // The sidebar's card may have come on screen since this render read it.
      if ((diskHolder !== null && diskHolder !== token) || (!diskFull && (sidebarShows(SIDEBAR_STORAGE) || sidebarShows(SIDEBAR_DISK)))) { tick((count) => count + 1); return; }
      diskHolder = token;
    }
    if (showing.get(view.kind) === view.key) return;
    showing.set(view.kind, view.key);
    reportUpgradeCard("shown", view.kind);
    mark(view.kind, "s");
  }, [shownKey]);
  const dismiss = () => {
    if (!view) return;
    reportUpgradeCard("dismissed", view.kind);
    setGone(view.key);
    mark(view.kind, "x");
  };
  const start: UpgradeUi["onUpgrade"] = (tier) => { if (view) { reportUpgradeCard("clicked", view.kind); setPressed(upgradeCardSource(view.kind)); } upgrade.start(tier); };
  return (
    <UpgradeCardView view={view} upgraded={show && upgraded !== null} upgrade={{ busy: upgrade.busy, note: upgrade.note, onUpgrade: start }}
      onDismiss={dismiss} onDone={() => setUpgraded(null)} onOpened={() => { if (view) reportUpgradeCard("clicked", view.kind); }}>
      {upgrade.dialog}
    </UpgradeCardView>
  );
}
