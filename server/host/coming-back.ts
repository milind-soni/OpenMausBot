// What goes in front of a 1:1 turn: a rule the person stated that was never recorded, and, when they have been away, what they usually ask for.
import { COMING_BACK_MS, offered, oldestUsualDay, parseUsualAsks } from "../usual-asks.ts";
import { memoryDate } from "../workspace.ts";

/** The newest of when the person last wrote in each other chat and this chat's person messages except the newest (the one being answered). */
export function previousPersonMessageAt(otherChatsAskedAt: readonly number[], thisChatPersonTimes: readonly number[]): number | undefined {
  const earlier = [...thisChatPersonTimes].sort((a, b) => a - b).slice(0, -1);
  const all = [...otherChatsAskedAt, ...earlier];
  return all.length ? Math.max(...all) : undefined;
}

/** Only the person's own message in their own 1:1 chat, once: not a bot's ask, a continuation, an automation or a recovery resend of the same line. */
export function comingBackApplies(turn: { conversations: boolean; personLine: boolean; recoveryRetry: boolean; memoryEnabled: boolean; owner: boolean }): boolean {
  return turn.conversations && turn.personLine && !turn.recoveryRetry && turn.memoryEnabled && turn.owner;
}

export const COMING_BACK_OPEN = "[Note from OpenMausBot for this turn, not the person's words]";
export const COMING_BACK_CLOSE = "[end of note]";
export const OPENER_MAX_WORDS = 5;

const words = new Intl.Segmenter(undefined, { granularity: "word" });
// Only a short, greeting-like message with nothing attached: anything longer is a request and the offer would tag onto its answer.
const greetingOnly = (text: string, attached: boolean) => !attached && !/<attached-(image|file)\b/.test(text) && [...words.segment(text)].filter((part) => part.isWordLike).length <= OPENER_MAX_WORDS;

export function createComingBack(deps: {
  readUsual: (botId: string) => string | null;
  previousAt: (botId: string, threadId: string) => number | undefined;
  missed: { note(botId: string): string };
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return {
    /** skills: the bot can write skills this turn; a missed rule asks it to. text/attached: the person's message, which decides whether the usual asks are offered. */
    note(botId: string, threadId: string, turn: { skills: boolean; text: string; attached: boolean }): string {
      try {
        const parts = [turn.skills ? deps.missed.note(botId) : ""];
        const was = deps.previousAt(botId, threadId);
        if (greetingOnly(turn.text, turn.attached) && was !== undefined && now() - was >= COMING_BACK_MS) {
          const oldest = oldestUsualDay(memoryDate(new Date(now())));
          const asks = offered(parseUsualAsks(deps.readUsual(botId) ?? "").filter((ask) => ask.last >= oldest));
          if (asks.length) parts.push(`The person is back after a while. They often ask you for: ${asks.map((ask) => ask.text).join("; ")}. If their message asks for anything at all, answer it and do not mention these. Otherwise offer these in one short line, such as "Want ${asks[0]!.text}, or something else?". Never run them unasked.`);
        }
        const text = parts.filter(Boolean).join("\n\n");
        return text && `${COMING_BACK_OPEN}\n${text}\n${COMING_BACK_CLOSE}`;
      } catch (error) {
        console.warn(`coming back: no note for ${botId}: ${(error as Error).message}`);
        return "";
      }
    },
  };
}
