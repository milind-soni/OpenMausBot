import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT } from "../chat-bubble";
import { cn } from "@/lib/cn";

/** What a bot says first to someone who has not written to it yet. Drawn from the bot as it is now, never stored. */
export function TeamGreeting({ bot }: { bot: Bot }) {
  return (
    <div data-team-greeting="" className="flex flex-1 flex-col items-start justify-end">
      <p dir="auto" className={cn(SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT)}>{bot.description.trim() || t("chat.emptyPrompt")}</p>
    </div>
  );
}
