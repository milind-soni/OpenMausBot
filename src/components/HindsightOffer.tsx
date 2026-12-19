import hindsightLogo from "@/assets/hindsight/logo.png";
import { track } from "@/lib/analytics";
import { t } from "@/lib/i18n";
import { NoticeCard, NotNowButton } from "./NoticeCard";

export type HindsightCardAction = "set_up" | "not_now" | "close";

export function reportHindsightOffer(action: "shown" | HindsightCardAction) {
  track("hindsight_offer", { action });
}

const CardMark = ({ className }: { className?: string }) => <img src={hindsightLogo} alt="" width={22} height={22} className={`${className ?? ""} size-[22px] rounded-md object-contain`} />;

export function HindsightOfferCard({ onDone }: { onDone: (action: HindsightCardAction) => void }) {
  return <NoticeCard titleId="hindsight-offer-title" notice="hindsight-offer" icon={CardMark} title={t("hindsightOffer.title")} onDismiss={() => onDone("close")}>
    <p className="mt-1 text-[13px] leading-[18px] text-ink-secondary">{t("hindsightOffer.body")}</p>
    <p data-hindsight-partner className="mt-1 text-[11px] leading-4 text-ink-tertiary">{t("hostedMcp.partner")}</p>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button type="button" className="ui-button" onClick={() => onDone("set_up")}>{t("hindsightOffer.setUp")}</button>
    </div>
    <NotNowButton onClick={() => onDone("not_now")} />
  </NoticeCard>;
}
