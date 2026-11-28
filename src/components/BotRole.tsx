import { Crown } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";

export function SidebarBotRole({ role }: { role: string }) {
  return (
    <span data-testid="bot-role" className="@container -ms-1.5 min-w-0 grow">
      <span title={role} className="block truncate ps-1.5 text-[13px] font-normal leading-[18px] text-ink-secondary @max-[3rem]:sr-only">
        <span className="sr-only">, </span>{role}
      </span>
    </span>
  );
}

export function chiefOfStaffBadge(bot: Bot) {
  if (!bot.chiefOfStaff) return null;
  const label = t("chat.chiefOfStaff");
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0 items-center rounded-full bg-accent/12 p-1.5 text-accent">
      <Crown size={11} aria-hidden="true" />
    </span>
  );
}
