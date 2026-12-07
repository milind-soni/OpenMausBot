import { appendComposerDraft } from "@/lib/drafts";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store";
import { ASK_BUTTON_SHAPE, ASK_CHIP_IDLE, returnFocusToComposer } from "./AskCard";

/** Where a team bot works: its department, else the whole team. */
const placeOf = (bot: Pick<Bot, "section">, team: string) => bot.section?.trim() || team;

export function teamStarterSuggestions(bot: Pick<Bot, "section">, team: string): string[] {
  const place = placeOf(bot, team);
  return [t("chat.teamStart.help", { place }), t("chat.teamStart.plan", { place }), t("chat.teamStart.update", { place })];
}

/** Under a team bot's greeting, until the first message or its instructions: one line, and a few things to ask that are
 * about its department rather than one person's errands. A pick only fills the message box; nothing is sent or set up. */
export function TeamBotStarter({ bot, team, threadId, transcript }: { bot: Bot; team: string; threadId: string; transcript: readonly Message[] }) {
  if (bot.soul?.trim() || transcript.some((line) => line.role === "user")) return null;
  const fill = (text: string) => {
    appendComposerDraft(`bot:${bot.id}:${threadId}`, text);
    returnFocusToComposer();
  };
  return (
    <section data-team-starter={bot.id} aria-label={t("chat.teamStart.title", { name: bot.name })} className="w-full max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))]">
      <p dir="auto" className="px-1 text-[13px] leading-[18px] text-ink-secondary">{t("chat.teamStart.title", { name: bot.name })}</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {teamStarterSuggestions(bot, team).map((text) => (
          <button key={text} type="button" data-team-starter-suggestion onClick={() => fill(text)} className={cn(ASK_BUTTON_SHAPE, ASK_CHIP_IDLE, "border text-start text-[13px] font-normal")}>
            <span dir="auto">{text}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
