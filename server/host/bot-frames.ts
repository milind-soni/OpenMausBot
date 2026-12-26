import { REPLAY_LONG_GAP_MAX_MS } from "./sse-replay.ts";

interface WiredBot { mainThreadId?: string | undefined }

/** How a stream takes a change of a bot: always as the whole bot; as the changed thread alone when it is one thread the
 * app knows (`?frames=thread`), else whole; or as the changed threads alone whatever they are, new ones and none too
 * (`&changes=any`). Whole bots repair an app that let an older answer overwrite a newer frame, so the last is only for one
 * that compares the two (`asOf`). */
export type BotFrameForm = "whole" | "thread" | "any";

export const takesThreadsAlone = (form: BotFrameForm, oneThread: boolean): boolean => form === "any" || (form === "thread" && oneThread);

export interface BotFramesDeps<Bot> {
  /** One numbered event. With `whole`, streams that take such a change as its threads alone get `payload` and the rest
   * get `whole`, or nothing when it is null. */
  broadcast(payload: Record<string, unknown>, options?: { whole: Record<string, unknown> | null; oneThread: boolean }): void;
  /** The bot as clients see it; with `onlyThreadIds`, carrying those threads alone. */
  wire(bot: Bot, onlyThreadIds?: ReadonlySet<string>): WiredBot;
  /** Whether a stream is open that gets the whole bot for such a change. */
  wholeListeners(oneThread: boolean): boolean;
  lastSeq(): number;
  now?(): number;
}

/** With no stream open that is sent the whole bot, a bot of up to this many threads still has it kept for one that comes back.
 * A larger bot's would push the other frames out of the replay buffer, which every stream resumes from: it is kept only for
 * one that has just closed. */
export const WHOLE_KEPT_THREADS = 200;

/** A change to some threads of a bot, or to none, is sent as the bot with those threads alone (`tasksPartial`) to streams
 * that take it so. Any other stream gets the whole bot. */
export function createBotFrames<Bot extends { id: string; tasks?: ReadonlyArray<{ threadId: string; routineRunId?: string | undefined }> }>(deps: BotFramesDeps<Bot>) {
  /** The last change of one thread, and the last other one, whose whole bot was not built. */
  let threadSkippedAt = 0, otherSkippedAt = 0;
  const { now = Date.now } = deps;
  /** When a stream was last closed that is sent the whole bot for other changes than one thread's. */
  let closedAt = -Infinity;
  /** The main thread each bot was last announced with: clients see it under a title of its own, so a move changes two threads. */
  const mainThreads = new Map<string, string | undefined>();

  function wirePartial(bot: Bot, threadIds: readonly string[]): WiredBot {
    const wired = deps.wire(bot, new Set(threadIds)), main = wired.mainThreadId, before = mainThreads.get(bot.id);
    if (mainThreads.has(bot.id) && before === main) return wired;
    mainThreads.set(bot.id, main);
    const moved = [before, main].filter((id): id is string => id !== undefined && !threadIds.includes(id));
    return moved.length ? deps.wire(bot, new Set([...threadIds, ...moved])) : wired;
  }

  return {
    /** `changed`: the one thread that did, or a list of them, empty when only the bot's own fields did. Without it, or
     * when one of them is gone, every stream gets the whole bot, which is how a client learns what is no longer there. */
    send(bot: Bot, changed?: string | readonly string[], extra: object = {}): void {
      const threadIds = typeof changed === "string" ? [changed] : changed;
      const known = threadIds?.length ? new Set(bot.tasks?.map((task) => task.threadId)) : null;
      // The app's whole frames leave out finished automation runs, its partial ones never do: for a change to thousands
      // of runs the whole frame is the small one.
      const wholeIsSmaller = threadIds && bot.tasks && threadIds.length > WHOLE_KEPT_THREADS
        && threadIds.length > bot.tasks.filter((task) => !task.routineRunId).length;
      if (!threadIds || !bot.tasks || wholeIsSmaller || threadIds.some((id) => !known!.has(id))) {
        const wired = deps.wire(bot);
        mainThreads.set(bot.id, wired.mainThreadId);
        deps.broadcast({ kind: "bot", bot: { ...wired, ...extra } });
        return;
      }
      const partial = { kind: "bot", bot: { ...wirePartial(bot, threadIds), ...extra }, tasksPartial: true };
      const oneThread = typeof changed === "string";
      const keepsWhole = !oneThread && (bot.tasks.length <= WHOLE_KEPT_THREADS || now() - closedAt < REPLAY_LONG_GAP_MAX_MS);
      const whole = keepsWhole || deps.wholeListeners(oneThread) ? { kind: "bot", bot: { ...deps.wire(bot), ...extra } } : null;
      // Both forms under one number: a second would take another of the replay buffer's places for the same change.
      deps.broadcast(partial, { whole, oneThread });
      if (!whole) { if (oneThread) threadSkippedAt = deps.lastSeq(); else otherSkippedAt = deps.lastSeq(); }
    },
    closed(form: BotFrameForm): void { if (form !== "any") closedAt = now(); },
    /** A stream cannot resume across a whole bot it would have been sent and that was never built: it loads everything again. */
    resumable: (since: number, form: BotFrameForm): boolean =>
      form === "any" || (otherSkippedAt <= since && (form === "thread" || threadSkippedAt <= since)),
  };
}
