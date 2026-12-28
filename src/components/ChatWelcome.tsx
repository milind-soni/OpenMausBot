import { useEffect, useRef, type RefObject } from "react";

import { botButtonTone } from "@/lib/bot-button";
import { t } from "@/lib/i18n";
import { isComputerPlace, type EffectivePlace } from "@/lib/place";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot, Message } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "./Avatar";
import { WelcomeJobs } from "./WelcomeJobs";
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

const answeredCalls = new Set<string>();

/** Until the person clicks into the welcome or types, its message box breathes a ring in the bot's colour (hierarchy.css).
 * Once answered it stays still for the rest of the session in that conversation. Focus alone does not answer it: the box
 * takes focus by itself when a chat opens. */
function useComposerCall(head: RefObject<HTMLDivElement | null>, threadId: string, color: Bot["color"]) {
  useEffect(() => {
    const dock = head.current?.closest<HTMLElement>("[data-chat-welcome]");
    if (!dock || answeredCalls.has(threadId) || dock.querySelector("textarea")?.value) return;
    const stop = () => {
      delete dock.dataset.call;
      dock.removeEventListener("pointerdown", answer);
      dock.removeEventListener("keydown", answer);
    };
    const answer = () => { answeredCalls.add(threadId); stop(); };
    dock.dataset.call = "";
    dock.style.setProperty("--call-ring", botButtonTone(color).fill);
    dock.addEventListener("pointerdown", answer);
    dock.addEventListener("keydown", answer);
    return stop;
  }, [head, threadId, color]);
}

export function ChatWelcomeHead({ bot }: { bot: Bot }) {
  const head = useRef<HTMLDivElement>(null);
  useComposerCall(head, bot.threadId, bot.color);
  return (
    <div ref={head} data-chat-welcome-head className="flex flex-col items-center gap-3 px-4 pb-6 text-center">
      <BotAvatar bot={bot} state="idle" size={64} motion="none" motionKey={0} />
      <h2 className="mt-1 text-balance text-[28px] font-semibold leading-[34px] tracking-[-0.01em] text-ink">{t("chat.welcome.task")}</h2>
      <p className="text-pretty text-[14px] text-ink-secondary">{t(isPlaceId(bot.id) ? "chat.welcome.type" : "chat.welcome.drop", { name: bot.name })}</p>
    </div>
  );
}

export function ChatWelcomeStarters({ bot, place }: { bot: Bot; place: EffectivePlace }) {
  const computer = !isPlaceId(bot.id) && (place === "auto" || isComputerPlace(place));
  return (
    <div data-chat-welcome-starters className="px-4">
      <WelcomeJobs bot={bot} hasComputer={computer} />
    </div>
  );
}
