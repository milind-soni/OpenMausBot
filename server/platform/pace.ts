import { refuse } from "./actions.ts";

const MINUTE_MS = 60_000;
export const MESSAGES_PER_USER = 10;
/** More than a bot can answer, and still a bound on what its users can make it cost. */
export const MESSAGES_PER_BOT = 120;

/** Counts the new messages of the last minute, in memory: for each user of a bot, and for the bot. */
export function createPace(now: () => number) {
  const recent = new Map<string, { subject: string; at: number }[]>();
  return {
    /** Counts one more message for both, or refuses it and counts it for neither. */
    count(bot: string, subject: string) {
      const at = now();
      const sent = (recent.get(bot) ?? []).filter(message => message.at <= at && at - message.at < MINUTE_MS);
      const freeIn = (counted: typeof sent, most: number) => counted.length < most ? 0 : counted[0]!.at + MINUTE_MS - at;
      const wait = Math.max(freeIn(sent, MESSAGES_PER_BOT), freeIn(sent.filter(message => message.subject === subject), MESSAGES_PER_USER));
      if (wait) refuse(429, "rate_limited", { retryAfter: Math.ceil(wait / 1000) });
      recent.set(bot, [...sent, { subject, at }]);
    },
  };
}
