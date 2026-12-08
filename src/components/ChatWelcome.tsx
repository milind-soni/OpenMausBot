import { CalendarClock, Mail, Monitor, Search, type LucideIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { startComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { isComputerPlace, type EffectivePlace } from "@/lib/place";
import { isPlaceId } from "@/lib/place-chat";
import type { LocaleKey } from "@/locales";
import type { Bot, Message } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "./Avatar";
import { setupCardOpen } from "./SetupOffer";

/** The dock while it is the welcome: it fills the pane and scrolls, and holds the same message box in its middle. */
export const WELCOME_DOCK = "absolute inset-0 z-[2] flex flex-col justify-center-safe overflow-y-auto overscroll-y-contain pb-4 pt-[var(--glass-top,3.5rem)] *:mx-auto *:w-full *:max-w-[47rem] *:shrink-0 [&_[data-composer-backdrop]]:hidden";

export const NO_ROWS: Message[] = [];

/** The line the server writes when it makes a bot is stamped with the moment its first conversation began. */
function seededGreeting(message: Message, bot: Bot): boolean {
  return message.role === "bot" && message.kind === "text" && message.at === bot.tasks?.find((task) => task.threadId === bot.threadId)?.createdAt;
}

/** A conversation nobody has written in, with nothing running or waiting to send: no rows, or only the bot's seeded
 * greeting. A greeting whose setup card is on screen stays a transcript, since the card is answered there. */
export function useChatWelcome(bot: Bot, messages: readonly Message[], on: boolean): boolean {
  const state = useStoreSelector((s) => ({ queued: s.pendingQueued[bot.threadId], instances: s.instances, team: s.config?.team?.name }), sameFields);
  if (!on || bot.busy || bot.waitingForTeammates || bot.hasMore || state.queued?.length) return false;
  const only = messages[0];
  if (!only) return true;
  return messages.length === 1 && seededGreeting(only, bot) && !(only.setupOffer && setupCardOpen(bot, bot.threadId, state.instances, state.team));
}

export function ChatWelcomeHead({ bot }: { bot: Bot }) {
  return (
    <div data-chat-welcome-head className="flex flex-col items-center gap-3 px-4 pb-6 text-center">
      <BotAvatar bot={bot} state="idle" size={64} motion="none" motionKey={0} />
      <h2 className="mt-1 text-balance text-[28px] font-semibold leading-[34px] tracking-[-0.01em] text-ink">{t("chat.welcome.heading")}</h2>
      <p className="text-pretty text-[14px] text-ink-secondary">{t("chat.welcome.line", { name: bot.name })}</p>
    </div>
  );
}

type Starter = { id: string; icon: LucideIcon; title: LocaleKey; hint: LocaleKey; start: LocaleKey };
const STARTERS: Starter[] = [
  { id: "research", icon: Search, title: "chat.welcome.research", hint: "chat.welcome.researchHint", start: "chat.welcome.researchStart" },
  { id: "computer", icon: Monitor, title: "chat.welcome.computer", hint: "chat.welcome.computerHint", start: "chat.welcome.computerStart" },
  { id: "catchUp", icon: Mail, title: "chat.welcome.catchUp", hint: "chat.welcome.catchUpHint", start: "chat.welcome.catchUpStart" },
  { id: "automate", icon: CalendarClock, title: "chat.welcome.automate", hint: "chat.welcome.automateHint", start: "chat.welcome.automateStart" },
];
const startText = (starter: Starter) => `${t(starter.start)} `;

/** Ways to begin, under the message box. A card only writes the start of a request there, for the person to finish
 * and send. The computer card is offered where the bot has a computer to work on. */
export function ChatWelcomeStarters({ bot, place }: { bot: Bot; place: EffectivePlace }) {
  const computer = !isPlaceId(bot.id) && (place === "auto" || isComputerPlace(place));
  const start = (event: MouseEvent<HTMLButtonElement>, starter: Starter) => {
    const field = event.currentTarget.closest("main")?.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea');
    startComposerDraft(`bot:${bot.id}:${bot.threadId}`, startText(starter), STARTERS.map(startText));
    field?.focus();
    requestAnimationFrame(() => field?.setSelectionRange(field.value.length, field.value.length));
  };
  return (
    <div data-chat-welcome-starters className="@container px-4">
      <ul aria-label={t("chat.welcome.starters")} className="grid grid-cols-1 gap-2 @md:grid-cols-2">
        {STARTERS.filter((starter) => computer || starter.id !== "computer").map((starter) => (
          <li key={starter.id} className="contents">
            <button type="button" data-starter={starter.id} onClick={(event) => start(event, starter)}
              className="flex min-w-0 items-center gap-3 rounded-xl border border-hairline/40 px-3.5 py-2.5 text-start hover:bg-raised">
              <starter.icon size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-ink">{t(starter.title)}</span>
                <span className="block truncate text-[12px] text-ink-secondary">{t(starter.hint)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-pretty text-center text-[12px] text-ink-tertiary">{t("chat.welcome.control", { name: bot.name })}</p>
    </div>
  );
}
