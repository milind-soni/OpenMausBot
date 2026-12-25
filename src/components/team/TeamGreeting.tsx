import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT } from "../chat-bubble";

const ABOUT_MAX = 200;

/** What a bot does, from the first line of its description, as a sentence. */
function aboutOf(bot: Pick<Bot, "description">): string {
  const line = bot.description.trim().split("\n")[0]!.trim();
  if (!line) return "";
  const short = line.length > ABOUT_MAX ? `${line.slice(0, ABOUT_MAX).replace(/\s+\S*$/u, "")}…` : line;
  const sentence = short[0]!.toLocaleUpperCase() + short.slice(1);
  return /[.!?…。！？]$/u.test(sentence) ? sentence : `${sentence}.`;
}

export function teamGreeting(bot: Pick<Bot, "name" | "description" | "defaultBot">, canAsk: boolean): string {
  const about = bot.defaultBot?.person ? "" : aboutOf(bot);
  if (!canAsk) return [t("chat.greeting.hello", { name: bot.name }), about].filter(Boolean).join(" ");
  return about ? t("chat.greeting.about", { name: bot.name, about }) : t("chat.greeting.plain", { name: bot.name });
}

/** What a bot says first to someone who has not written to it yet, and what their conversation then opens with. Drawn
 * from the bot as it is now, never stored. `onlyYou`: nobody else reads this conversation with a bot others use too. */
export function TeamGreeting({ botId, canAsk, onlyYou = false }: { botId: string; canAsk: boolean; onlyYou?: boolean }) {
  const bot = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId));
  if (!bot) return null;
  return (
    <>
      <p data-team-greeting="" dir="auto" className={cn("w-fit [overflow-wrap:anywhere]", SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT)}>{teamGreeting(bot, canAsk)}</p>
      {onlyYou && <p data-only-you="" className="-mt-3 ps-3 text-[13px] leading-5 text-ink-tertiary">{t("teamChat.onlyYou")}</p>}
    </>
  );
}
