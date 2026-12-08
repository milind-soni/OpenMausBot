import { ExternalLink } from "lucide-react";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

export const GROK_BUILD_PRICING_URL = "https://grok.com/pricing";

/** Why an engine can't run for its sign-in, in the person's language when the app knows the words. */
export function blockedReasonText(snapshot: Pick<InstanceInfo["snapshot"], "paidPlanRequired" | "authenticationUnavailableReason">): string | undefined {
  if (snapshot.paidPlanRequired) return t(snapshot.paidPlanRequired === "api-key" ? "engineSetup.grokBuild.paidPlanKey" : "engineSetup.grokBuild.paidPlan");
  return snapshot.authenticationUnavailableReason;
}

/** A Grok Build account without a paid plan: what to do, and where the plans are. */
export function PaidPlanNotice({ method }: { method: "login" | "api-key" }) {
  return (
    <div data-paid-plan-required={method} className="mt-1 space-y-1.5">
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t(method === "api-key" ? "engineSetup.grokBuild.paidPlanKey" : "engineSetup.grokBuild.paidPlan")}</p>
      <a href={GROK_BUILD_PRICING_URL} target="_blank" rel="noopener noreferrer" onClick={(event) => {
        if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(GROK_BUILD_PRICING_URL); }
      }} className="inline-flex items-center gap-1.5 text-[12px] font-medium text-accent hover:underline">
        {t("engineSetup.grokBuild.seePlans")} <ExternalLink size={12} />
      </a>
    </div>
  );
}
