import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";

import type { CloudPlanBridge } from "../../electron/cloud-account.mjs";
import type { CloudUsage } from "../../electron/cloud-home.mjs";
import { cn } from "@/lib/cn";
import { UPGRADE_POPUP_SOURCE, type UpgradePopupView } from "@/lib/cloud-popup";
import { t } from "@/lib/i18n";
import { MausAvatar } from "./Avatar";
import { NeverAgainButton, useCloudPopupKeys } from "./CloudOfferPopup";
import { NoteLine, useUpgrade, type UpgradeUi } from "./CloudUsageMeter";
import { NotNowButton, PRIMARY_BUTTON } from "./NoticeCard";

const TITLE = "cloud-upgrade-popup-title";
/** The upgrade's confirmation goes over everything the popup itself is over. */
const LAYER = "z-[80]";

/** The popup as it looks: what the next plan raises, each with the Admin's number, its price, one Upgrade (the usual one:
 * the preview, then the person's confirmation), Not now and Don't show again. `done`: the upgrade's own line, and Got it. */
export function CloudUpgradePopupView({ view, upgrade, done, onDismiss, onNever }: {
  view: UpgradePopupView; upgrade: UpgradeUi; done: boolean; onDismiss: () => void; onNever: () => void;
}) {
  useCloudPopupKeys(onDismiss);
  return (
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4 motion-reduce:animate-none">
      <div role="dialog" aria-modal="true" aria-labelledby={TITLE} data-cloud-offer-popup="upgrade" tabIndex={-1}
        className="ui-modal animate-pop-in relative outline-none flex w-[min(380px,calc(100vw-32px))] flex-col items-center border-0 px-6 pb-3 pt-8 text-center text-ink motion-reduce:animate-none">
        <div aria-hidden="true"><MausAvatar color="chrome" size={52} state="idle" animated={false} /></div>
        <h2 id={TITLE} className="mt-5 text-[19px] font-semibold leading-6 tracking-[-0.012em] [text-wrap:balance]">{view.title}</h2>
        {done ? <>
          <div className="mt-3 self-stretch"><NoteLine note={upgrade.note} /></div>
          <button type="button" onClick={onDismiss} className={cn(PRIMARY_BUTTON, "mb-3 mt-5 w-full justify-center")}>{t("roomCard.gotIt")}</button>
        </> : <>
          <ul className="mt-3 flex flex-col gap-1.5 self-stretch text-start text-[14px] leading-5 text-ink-secondary">
            {view.points.map(point => <li key={point} className="flex items-start gap-2">
              <Check size={14} className="mt-[3px] shrink-0 text-ink-secondary" aria-hidden="true" />{point}
            </li>)}
          </ul>
          <p data-cloud-offer-price="" className="mt-3 self-stretch text-start text-[12px] leading-4 text-ink-secondary">{view.price}</p>
          <button type="button" disabled={upgrade.busy !== null} onClick={() => upgrade.onUpgrade(view.tier)} className={cn(PRIMARY_BUTTON, "mt-5 w-full justify-center")}>
            {upgrade.busy === "preview" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {view.action}
          </button>
          {upgrade.note && <div className="mt-2 self-stretch text-start"><NoteLine note={upgrade.note} /></div>}
          <div className="mt-1 flex flex-col items-center"><NotNowButton onClick={onDismiss} /><NeverAgainButton onClick={onNever} /></div>
        </>}
        <button type="button" onClick={onDismiss} aria-label={t("common.close")} className="ui-icon-button absolute end-3 top-3"><X size={16} /></button>
      </div>
    </div>
  );
}

/** For someone who pays for a plan below the top one, on their own Cloud's page (AppNotices, src/lib/cloud-popup.ts). */
export function CloudUpgradePopup({ view, usage, bridge, onClicked, onDismiss, onNever }: {
  view: UpgradePopupView; usage: CloudUsage | null; bridge: CloudPlanBridge | undefined; onClicked: () => void; onDismiss: () => void; onNever: () => void;
}) {
  const [upgraded, setUpgraded] = useState<string | null>(null);
  const upgrade = useUpgrade(bridge, usage, UPGRADE_POPUP_SOURCE, setUpgraded, LAYER);
  const start: UpgradeUi["onUpgrade"] = (tier) => { onClicked(); upgrade.start(tier); };
  return <>
    {!upgrade.confirming && <CloudUpgradePopupView view={view} upgrade={{ busy: upgrade.busy, note: upgrade.note, onUpgrade: start }} done={upgraded !== null} onDismiss={onDismiss} onNever={onNever} />}
    {upgrade.dialog}
  </>;
}
