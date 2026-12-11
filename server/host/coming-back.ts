// What goes in front of a 1:1 turn: a rule the person stated that was never recorded, and, when they have been away, what they usually ask for.
import { COMING_BACK_MS, offered, oldestUsualDay, parseUsualAsks } from "../usual-asks.ts";
import { memoryDate } from "../workspace.ts";

/** The newest of the other chats' first-message times and this chat's person messages except the newest (the one being answered). */
export function previousPersonMessageAt(otherChatsAskedAt: readonly number[], thisChatPersonTimes: readonly number[]): number | undefined {
  const earlier = [...thisChatPersonTimes].sort((a, b) => a - b).slice(0, -1);
  const all = [...otherChatsAskedAt, ...earlier];
  return all.length ? Math.max(...all) : undefined;
}

/** Only the person's own message in their own 1:1 chat, once: not a bot's ask, a continuation, an automation or a recovery resend of the same line. */
export function comingBackApplies(turn: { conversations: boolean; personLine: boolean; recoveryRetry: boolean; memoryEnabled: boolean }): boolean {
  return turn.conversations && turn.personLine && !turn.recoveryRetry && turn.memoryEnabled;
}

export function createComingBack(deps: {
  readUsual: (botId: string) => string | null;
  previousAt: (botId: string, threadId: string) => number | undefined;
  missed: { note(botId: string): string };
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return {
    note(botId: string, threadId: string): string {
      const parts = [deps.missed.note(botId)];
      const was = deps.previousAt(botId, threadId);
      if (was !== undefined && now() - was >= COMING_BACK_MS) {
        const oldest = oldestUsualDay(memoryDate(new Date(now())));
        const asks = offered(parseUsualAsks(deps.readUsual(botId) ?? "").filter((ask) => ask.last >= oldest));
        if (asks.length) parts.push(`The person is back after a while. They often ask you for: ${asks.map((ask) => ask.text).join("; ")}. If their message does not already ask for something, offer these in one short line, such as "Want ${asks[0]!.text}, or something else?". Never run them unasked.`);
      }
      return parts.filter(Boolean).join("\n\n");
    },
  };
}
