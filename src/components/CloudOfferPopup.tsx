import { cloudEntry } from "@/lib/cloud-entry";
import { useEffect } from "react";
import { Check, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { CloudOfferView } from "@/lib/cloud-offer-popup";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { MausAvatar } from "./Avatar";
import { NotNowButton, PRIMARY_BUTTON } from "./NoticeCard";

export const CLOUD_OFFER_POPUP = "[data-cloud-offer-popup]";
const TITLE = "cloud-offer-popup-title";
const POINTS: readonly LocaleKey[] = ["cloudOffer.alwaysOn", "cloudOffer.phone", "cloudOffer.noSetup"];

/** Focus goes to the dialog itself, never a button, so a key meant for the composer can't act on it; Escape closes it and
 * Tab stays among its buttons. */
export function useCloudPopupKeys(onDismiss: () => void): void {
  useEffect(() => {
    document.querySelector<HTMLElement>(CLOUD_OFFER_POPUP)?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const root = document.querySelector<HTMLElement>(CLOUD_OFFER_POPUP);
      if (!root) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = [...root.querySelectorAll<HTMLButtonElement>("button")].filter((button) => !button.disabled);
      event.preventDefault();
      const at = controls.indexOf(document.activeElement as HTMLButtonElement), step = event.shiftKey ? -1 : 1;
      controls[at === -1 ? (step > 0 ? 0 : controls.length - 1) : (at + step + controls.length) % controls.length]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
}

/** Under Not now, where the popup comes back (src/lib/cloud-popup.ts): the one way to stop it for good. */
export function NeverAgainButton({ onClick }: { onClick: () => void }) {
  return <button type="button" data-cloud-popup-never="" className="pb-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline" onClick={onClick}>{t("cloudPopup.never")}</button>;
}

/** What MausBot Cloud gives, its price lines when the Admin's offer was read, and one way in (AppNotices,
 * src/lib/cloud-offer-popup.ts). Get MausBot Cloud, Not now, × and Escape close it; `onNever` (where it comes back) adds
 * Don't show again. */
export function CloudOfferPopup({ view, onBuy, onDismiss, onNever }: { view: CloudOfferView; onBuy: () => void; onDismiss: () => void; onNever?: () => void }) {
  useCloudPopupKeys(onDismiss);

  return (
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4 motion-reduce:animate-none">
      <div role="dialog" aria-modal="true" aria-labelledby={TITLE} data-cloud-offer-popup="" tabIndex={-1}
        className="ui-modal animate-pop-in relative max-h-full overflow-y-auto overscroll-contain outline-none flex w-[min(380px,calc(100vw-32px))] flex-col items-center border-0 px-6 pb-3 pt-8 text-center text-ink motion-reduce:animate-none">
        <div aria-hidden="true"><MausAvatar color="chrome" size={52} state="idle" animated={false} /></div>
        <h2 id={TITLE} className="mt-5 text-[19px] font-semibold leading-6 tracking-[-0.012em]">{t("cloudOffer.title")}</h2>
        <ul className="mt-3 flex flex-col gap-1.5 self-stretch text-start text-[14px] leading-5 text-ink-secondary">
          {POINTS.map(point => <li key={point} className="flex items-start gap-2">
            <Check size={14} className="mt-[3px] shrink-0 text-ink-secondary" aria-hidden="true" />{t(point)}
          </li>)}
        </ul>
        {(view.price || view.credit) && <div data-cloud-offer-price="" className="mt-4 self-stretch rounded-[10px] bg-ink/[0.04] px-3 py-2 text-start text-[13px] leading-[18px] text-ink-secondary">
          {view.price && <p className="font-medium text-ink">{view.price}</p>}
          {view.credit && <p className={cn(view.price && "mt-0.5")}>{t("cloudOffer.credit")}</p>}
        </div>}
        <button type="button" ref={onNever ? cloudEntry.popup : cloudEntry.update} onClick={onBuy} className={cn(PRIMARY_BUTTON, "mt-5 w-full")}>{t("pro.seePlans")}</button>
        <div className="mt-1 flex flex-col items-center"><NotNowButton onClick={onDismiss} />{onNever && <NeverAgainButton onClick={onNever} />}</div>
        <button type="button" onClick={onDismiss} aria-label={t("common.close")} className="ui-icon-button absolute end-3 top-3"><X size={16} /></button>
      </div>
    </div>
  );
}
