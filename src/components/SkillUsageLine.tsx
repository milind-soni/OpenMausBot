import { intlLocale, t } from "@/lib/i18n";
import type { SkillUsageWire } from "../../shared/skill-usage";

const day = (at: number) => new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(at);

export function SkillUsageLine({ usage, botName }: { usage?: SkillUsageWire; botName?: string }) {
  if (!usage?.lastUsedAt) return <span>{t("skills.library.notUsed")}</span>;
  return (
    <span>
      {usage.uses === 1
        ? t("skills.library.usedOnce", { date: day(usage.lastUsedAt) })
        : t("skills.library.usedTimes", { count: usage.uses, date: day(usage.lastUsedAt) })}
      {botName ? ` ${t("skills.library.usedBy", { bot: botName })}` : ""}
    </span>
  );
}
