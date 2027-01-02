import type { Bot, Group, Message, TaskUsage } from "@/state/store";
import { contextShare } from "./usage";

export const CONTEXT_WARNING_PERCENT = 80;

export function canCompactConversation(bot: Pick<Bot, "busy" | "switchingTo">, messages: readonly Message[]): boolean {
  if (bot.busy || bot.switchingTo || !messages.length || messages.at(-1)?.compaction?.fresh) return false;
  const compaction = messages.findLastIndex((message) => message.kind === "compaction");
  const reply = messages.findLastIndex((message) => message.role === "bot" && message.kind === "text");
  return compaction <= reply;
}

type ContextMessage = Pick<Message, "role" | "kind" | "turnId" | "turnTerminal">;

export function compactedSinceReading(messages: readonly ContextMessage[], busy = false): boolean {
  const compaction = messages.findLastIndex((message) => message.kind === "compaction");
  if (compaction < 0) return false;
  // Usage is published at turn completion. Older messages have no turn markers.
  const asked = busy ? messages.findLastIndex((message) => message.role === "user") : messages.length;
  for (let i = messages.length - 1; i > compaction; i--) {
    const message = messages[i];
    if (message.role !== "bot" || message.kind !== "text") continue;
    if (message.turnId ? message.turnTerminal : i < asked) return false;
  }
  return true;
}

/** The header pill's reading, from 80% of a known window until the conversation is compacted. The message box's
 * context button keeps a reading for every thread, so the header stays quiet below that. */
export interface ThreadContextReading {
  tokens: number;
  window: number;
  percent: number;
}

export function threadContextWarning(usage: TaskUsage | undefined, messages: readonly ContextMessage[], busy = false): ThreadContextReading | null {
  const share = usage ? contextShare(usage) : null;
  if (!share || share.window === undefined || share.percent === undefined || share.percent < CONTEXT_WARNING_PERCENT) return null;
  if (compactedSinceReading(messages, busy)) return null;
  return { tokens: share.tokens, window: share.window, percent: share.percent };
}

export function roomContextWarnings(group: Pick<Group, "memberContext">, members: readonly Bot[]):
  Array<{ bot: Bot; tokens: number; percent: number; requested: boolean }> {
  return members.flatMap((bot) => {
    const reading = group.memberContext?.[bot.id];
    if (!reading || !(reading.window > 0)) return [];
    const percent = Math.min(999, Math.round((reading.tokens / reading.window) * 100));
    return percent >= CONTEXT_WARNING_PERCENT ? [{ bot, tokens: reading.tokens, percent, requested: reading.compactRequested === true }] : [];
  });
}
