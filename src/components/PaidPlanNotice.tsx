import { ExternalLink } from "lucide-react";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { InstanceInfo } from "@/state/store";
import type { DeviceSignInProvider } from "../../shared/device-sign-in";

interface Plans { url: string; seePlans: LocaleKey; needed: Record<"login" | "api-key", LocaleKey> }

const GROK_BUILD: Plans = {
  url: "https://grok.com/pricing",
  seePlans: "engineSetup.grokBuild.seePlans",
  needed: { login: "engineSetup.grokBuild.paidPlan", "api-key": "engineSetup.grokBuild.paidPlanKey" },
};
const COPILOT: Plans = {
  url: "https://github.com/features/copilot",
  seePlans: "engineSetup.copilot.seePlans",
  needed: { login: "engineSetup.copilot.noPlan", "api-key": "engineSetup.copilot.noPlanToken" },
};
/** The two engines that report an account whose plan cannot run them. */
const plansOf = (provider: DeviceSignInProvider) => provider === "copilot" ? COPILOT : GROK_BUILD;

/** Why an engine can't run for its sign-in, in the person's language when the app knows the words. */
export function blockedReasonText(snapshot: Pick<InstanceInfo["snapshot"], "paidPlanRequired" | "authenticationUnavailableReason">, provider: DeviceSignInProvider): string | undefined {
  return snapshot.paidPlanRequired ? t(plansOf(provider).needed[snapshot.paidPlanRequired]) : snapshot.authenticationUnavailableReason;
}

/** An account whose plan doesn't include the engine: what to do, and where the plans are. */
export function PaidPlanNotice({ provider, method }: { provider: DeviceSignInProvider; method: "login" | "api-key" }) {
  const { url, seePlans, needed } = plansOf(provider);
  return (
    <div data-paid-plan-required={method} className="mt-1 space-y-1.5">
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t(needed[method])}</p>
      <a href={url} target="_blank" rel="noopener noreferrer" onClick={(event) => {
        if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(url); }
      }} className="inline-flex items-center gap-1.5 text-[12px] font-medium text-accent hover:underline">
        {t(seePlans)} <ExternalLink size={12} />
      </a>
    </div>
  );
}
