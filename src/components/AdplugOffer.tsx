import adplugLogo from "@/assets/adplug/logo.png";
import { track } from "@/lib/analytics";
import { t } from "@/lib/i18n";
import { ADPLUG_OFFER_SIGN_UP } from "../../shared/hosted-mcp-apps";
import { LinkButton, NoticeCard, NotNowButton } from "./NoticeCard";

export type AdplugCardAction = "visit" | "set_up" | "not_now" | "close";

export function reportAdplugOffer(action: "shown" | AdplugCardAction) {
  track("adplug_offer", { action });
}

const CardMark = ({ className }: { className?: string }) => <img src={adplugLogo} alt="" width={22} height={22} className={`${className ?? ""} size-[22px] rounded-md object-contain`} />;

export function AdplugOfferCard({ setUp, onDone }: { setUp: boolean; onDone: (action: AdplugCardAction) => void }) {
  return <NoticeCard titleId="adplug-offer-title" notice="adplug-offer" icon={CardMark} title={t("adplugOffer.title")} onDismiss={() => onDone("close")}>
    <p className="mt-1 text-[13px] leading-[18px] text-ink-secondary">{t("adplug.description")}</p>
    <p data-adplug-partner className="mt-1 text-[11px] leading-4 text-ink-tertiary">{t("hostedMcp.partner")}</p>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <LinkButton url={ADPLUG_OFFER_SIGN_UP} label={t("adplugOffer.visit")} onOpened={() => onDone("visit")} />
      {setUp && <button type="button" className="ui-button" onClick={() => onDone("set_up")}>{t("adplugOffer.setUp")}</button>}
    </div>
    <NotNowButton onClick={() => onDone("not_now")} />
  </NoticeCard>;
}
