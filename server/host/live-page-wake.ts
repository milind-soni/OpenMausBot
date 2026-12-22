import type { LiveWake } from "../chat-apps.ts";
import { OUTSIDE, type WorkOrigin } from "../peer-provenance.ts";

export interface LivePageWakeDeps {
  /** The pages' bot: the speaker named in a room, else the conversation's own bot. */
  bot(threadId: string, botId: string | undefined): { id: string } | null | undefined;
  room(threadId: string): boolean;
  directChat(botId: string, threadId: string): boolean;
  /** A turn running or queued in that conversation. */
  busy(botId: string, threadId: string): boolean;
  start(botId: string, prompt: string, options: { threadId: string; cardContinuation: true; ownRoot: true; origin: WorkOrigin }): Promise<unknown>;
}

/** Starts the bot whose live pages stopped updating, in its own direct chat only: a room's page has no one bot to start.
 * The host's note is not the person's request, so the turn carries an outside origin. */
export function createLivePageWake(deps: LivePageWakeDeps) {
  return async ({ threadId, botId, prompt }: { threadId: string; botId: string | undefined; prompt: string }): Promise<LiveWake> => {
    const bot = deps.bot(threadId, botId);
    if (!bot || deps.room(threadId) || !deps.directChat(bot.id, threadId)) return "skip";
    if (deps.busy(bot.id, threadId)) return "busy";
    try {
      await deps.start(bot.id, prompt, { threadId, cardContinuation: true, ownRoot: true, origin: OUTSIDE });
      return "started";
    } catch {
      return "refused";
    }
  };
}
