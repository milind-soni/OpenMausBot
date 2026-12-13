import { useEffect, useRef, useState } from "react";
import type { Bot, Message } from "@/state/store";
import { useTurnLive, type TurnLive } from "@/state/turn-status";
import { stateForBot, type LiveActivity, type MascotBotProfile } from "@/lib/mascot";
import { BotAvatar, type BotAvatarProps } from "./Avatar";
import { t } from "@/lib/i18n";
import { sidebarMessage, sidebarStatus, turnNowPhrases } from "@/lib/live-activity";
import { madeKey } from "@/lib/friendly-activity";
import { useAdvancedMode } from "@/lib/interface-mode";
import { SubagentBadge } from "./SubagentBadge";

/** How long a sidebar line holds one phrase before it may show the next, so a busy bot's row doesn't flicker. */
export const SIDEBAR_PHRASE_HOLD_MS = 5000;

/** `text`, but changing at most once per `holdMs`: a newer value waits out the rest of the hold, and the last one wins.
 * Clearing (no text: the step ended) shows at once, so a finished thread never still says it is working. */
export function useHeldText<T extends string | undefined>(text: T, holdMs = SIDEBAR_PHRASE_HOLD_MS): T {
  const [shown, setShown] = useState(text);
  const shownAt = useRef(Date.now());
  useEffect(() => {
    if (text === shown) return;
    const show = () => { shownAt.current = Date.now(); setShown(text); };
    const wait = shownAt.current + holdMs - Date.now();
    if (wait <= 0 || text === undefined) return show();
    const timer = setTimeout(show, wait);
    return () => clearTimeout(timer);
  }, [text, shown, holdMs]);
  return shown;
}

/** The conversation a working bot's row speaks for: the open one when it is working, else the first one that is. */
export function workingThreadId(bot: Pick<Bot, "threadId" | "tasks">): string {
  const tasks = bot.tasks ?? [];
  if (tasks.some((task) => task.threadId === bot.threadId && task.busy)) return bot.threadId;
  return tasks.find((task) => task.busy)?.threadId ?? bot.threadId;
}

/** How long the mascot keeps acting out one step, so quick tool calls in a row don't make it twitch. */
export const MASCOT_ACTIVITY_HOLD_MS = 1500;

export function useHeldActivity(live: TurnLive): LiveActivity | undefined {
  return useHeldText(live.ended ? undefined : live.status?.activity, MASCOT_ACTIVITY_HOLD_MS);
}

type LiveBot = BotAvatarProps["bot"] & MascotBotProfile & Pick<Bot, "threadId" | "tasks">;

/** A bot's avatar acting out the step its working conversation is on. */
export function LiveBotAvatar({ bot, messages, ...props }: Omit<BotAvatarProps, "bot" | "state"> & { bot: LiveBot; messages: MascotBotProfile["messages"] }) {
  const liveActivity = useHeldActivity(useTurnLive(workingThreadId(bot)));
  return <BotAvatar bot={bot} state={stateForBot({ ...bot, messages, liveActivity })} {...props} />;
}

export function SidebarWorkingStep({ bot, last, subagentMessages = [] }: { bot: Pick<Bot, "threadId" | "tasks">; last?: Message; subagentMessages?: readonly Message[] }) {
  const threadId = workingThreadId(bot);
  const live = useTurnLive(threadId);
  const message = threadId === bot.threadId ? last : undefined;
  // Simple mode: a page or write-up says what it makes ("Putting the page together"), still without the file's name.
  const made = useAdvancedMode() ? null : madeKey(live.status, message);
  const phrase = made ? t(made) : turnNowPhrases(sidebarStatus(live.status), sidebarMessage(message))?.phrases[0];
  const shown = useHeldText(phrase ?? t("chat.activity.thinking"));
  return <span dir="auto" data-sidebar-working-phrase="" className="truncate">{shown}<SubagentBadge messages={subagentMessages} threadId={threadId} /></span>;
}
