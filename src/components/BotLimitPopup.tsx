import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, X } from "lucide-react";
import { CLOUD_UPGRADE_URL } from "@/lib/app-links";
import { botRoom, closeBotLimit, planRefusal, showBotLimit, useBotLimitReason, useCreatedPausedBot, type BotLimitReason } from "@/lib/bot-limit";
import { cloudPlanLabel } from "@/lib/cloud-plan";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { MausAvatar } from "./Avatar";
import { AwakeBotsPicker } from "./AwakeBotsPicker";
import { useCloudPlanSnapshot } from "./CloudTrialNotice";
import { NoteLine, UpgradeButton, usageBridge, useUpgrade } from "./CloudUsageMeter";
import { LinkButton, NotNowButton, PRIMARY_BUTTON } from "./NoticeCard";

const POPUP = "[data-bot-limit-popup]";
const TITLE = "bot-limit-title";
const BODY = "bot-limit-body";
/** Above every dialog a person can press a create button in, and the upgrade's confirmation with it. */
const LAYER = "z-[80]";

export function BotLimitPopup() {
  const { turns, loaded } = useStoreSelector((state) => ({ turns: state.config?.planTurns, loaded: Boolean(state.config) }), sameFields);
  const seen = useRef<number | undefined | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const next = planRefusal(seen.current, turns);
    seen.current = next.seen;
    if (next.show) showBotLimit(next.show);
  }, [loaded, turns?.refusedAt]);
  const reason = useBotLimitReason(), created = useCreatedPausedBot();
  return reason ? <BotLimitDialog reason={reason} created={created} onClose={closeBotLimit} /> : null;
}

function BotLimitDialog({ reason, created, onClose }: { reason: BotLimitReason; created: string | null; onClose: () => void }) {
  const { cloudHome, limit, awake, runningTurns, noRoom, createdName } = useStoreSelector(
    (state) => ({
      cloudHome: state.config?.cloudHome === true,
      limit: state.config?.botLimit,
      awake: state.config?.awakeLimit,
      runningTurns: state.config?.planTurns?.running ?? 2,
      noRoom: state.config?.botLimit !== undefined && botRoom(state) === 0,
      createdName: created ? state.bots.find((bot) => bot.id === created)?.name ?? "" : "",
    }),
    sameFields,
  );
  const bridge = usageBridge(cloudHome);
  const plan = useCloudPlanSnapshot(bridge);
  const usage = plan?.status === "paid" ? plan.usage ?? null : null;
  const [upgraded, setUpgraded] = useState<string | null>(null);
  const [planFailed, setPlanFailed] = useState(false);
  const upgrade = useUpgrade(bridge, usage, "app_usage", setUpgraded, LAYER);
  const confirming = upgrade.confirming;
  // The Admin tells this Cloud about a new plan within a minute; until then the plan page and this Cloud disagree.
  const goingThrough = plan?.tier !== undefined && plan.tier !== "starter";
  const settled = upgraded !== null || goingThrough;
  const picking = (reason === "paused" || reason === "created") && awake !== undefined && !settled;

  useEffect(() => {
    document.querySelector<HTMLElement>(`${POPUP} button`)?.focus();
  }, [plan === null, Boolean(usage), settled]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const root = document.querySelector<HTMLElement>(POPUP);
      if (!root) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      const controls = [...root.querySelectorAll<HTMLButtonElement>("button")].filter((button) => !button.disabled);
      const at = controls.indexOf(document.activeElement as HTMLButtonElement), step = event.shiftKey ? -1 : 1;
      controls[at === -1 ? (step > 0 ? 0 : controls.length - 1) : (at + step + controls.length) % controls.length]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const title = upgraded ? t("usageMeter.done", { plan: cloudPlanLabel(upgraded) })
    : goingThrough ? t("usageMeter.pending")
      : reason === "tasks" ? t("botLimit.tasks.title", { count: runningTurns })
        : reason === "created" ? t("botLimit.created.title", { name: createdName })
          : reason === "paused" ? t("botLimit.paused.title", { count: awake ?? limit ?? 5 })
            : noRoom && limit !== undefined ? t("botLimit.title", { count: limit }) : t("botLimit.titleTooMany");
  const body = reason === "tasks" ? t("botLimit.tasks.body") : reason === "paused" ? t("botLimit.paused.body", { count: awake ?? limit ?? 5 })
    : reason === "created" ? t("botLimit.created.body", { count: awake ?? 5 }) : null;
  // A person's other Cloud reads its plan but upgrades on its Plan page; a browser tab or a paired device has no bridge at all.
  const inApp = Boolean(bridge && (usage || plan === null));

  return createPortal(<>
    {!confirming && (
      <div className={cn("ui-scrim fixed inset-0 flex items-center justify-center p-4 motion-reduce:animate-none", LAYER)}>
        <div role="dialog" aria-modal="true" aria-labelledby={TITLE} aria-describedby={settled ? undefined : BODY} data-bot-limit-popup=""
          className="ui-modal animate-pop-in relative flex w-[min(380px,calc(100vw-32px))] flex-col items-center border-0 px-6 pb-3 pt-8 text-center text-ink motion-reduce:animate-none">
          <div aria-hidden="true"><MausAvatar color="chrome" size={52} state="idle" animated={false} /></div>
          <h2 id={TITLE} className="mt-5 text-[19px] font-semibold leading-6 tracking-[-0.012em] [text-wrap:balance]">{title}</h2>
          {!settled && <p id={BODY} className="mt-1.5 text-[14px] leading-5 text-ink-secondary [text-wrap:pretty]">{body ?? t(inApp ? "botLimit.body" : "botLimit.bodyElsewhere")}</p>}
          {picking && <AwakeBotsPicker limit={awake} onSaved={onClose} {...(reason === "created" && created ? { swapIn: created } : {})} />}
          {settled ? (
            <button type="button" onClick={onClose} className={cn(PRIMARY_BUTTON, "mt-5 w-full justify-center")}>{t("roomCard.gotIt")}</button>
          ) : usage ? (
            <div className="mt-5 w-full">
              <UpgradeButton usage={usage} upgrade={{ busy: upgrade.busy, note: upgrade.note, onUpgrade: upgrade.start }} className="w-full justify-center" />
            </div>
          ) : !bridge ? (
            <div className="mt-5 w-full [&>div]:w-full"><LinkButton url={CLOUD_UPGRADE_URL} label={t("botLimit.openPlan")} className={cn(PRIMARY_BUTTON, "w-full justify-center")} /></div>
          ) : plan !== null ? (
            <button type="button" className={cn(PRIMARY_BUTTON, "mt-5 w-full justify-center")} onClick={() => { setPlanFailed(false); void bridge.manage().then(onClose, () => setPlanFailed(true)); }}>
              {t("botLimit.openPlan")}<ArrowUpRight size={14} aria-hidden="true" />
            </button>
          ) : null}
          {planFailed && <p role="alert" className="mt-2 text-[12px] text-danger">{t("notice.openFailed")}</p>}
          {upgrade.note && !upgraded && <div className="mt-2"><NoteLine note={upgrade.note} /></div>}
          {!settled && <div className="mt-1"><NotNowButton onClick={onClose} /></div>}
          <button type="button" onClick={onClose} aria-label={t("common.close")} className="ui-icon-button absolute end-3 top-3"><X size={16} /></button>
        </div>
      </div>
    )}
    {upgrade.dialog}
  </>, document.body);
}
