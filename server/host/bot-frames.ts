interface WiredBot { mainThreadId?: string | undefined }

export interface BotFramesDeps<Bot> {
  /** One numbered event. With `whole`, streams that take thread frames get `payload` and the rest get `whole`, or
   * nothing when it is null. */
  broadcast(payload: Record<string, unknown>, options?: { whole: Record<string, unknown> | null }): void;
  /** The bot as clients see it; with `onlyThreadIds`, carrying those threads alone. */
  wire(bot: Bot, onlyThreadIds?: ReadonlySet<string>): WiredBot;
  /** Whether a stream is open that takes only whole frames. */
  wholeListeners(): boolean;
  lastSeq(): number;
}

/** With no whole-frame stream open, a bot of up to this many threads still has its whole frame kept for one that comes
 * back. A larger bot's would push the other frames out of the replay buffer, which every stream resumes from. */
export const WHOLE_KEPT_THREADS = 200;

/** A change to some threads of a bot, or to none, is sent as the bot with those threads alone (`tasksPartial`) to streams
 * that asked for it. Any other stream gets the whole bot. */
export function createBotFrames<Bot extends { id: string; tasks?: ReadonlyArray<{ threadId: string; routineRunId?: string | undefined }> }>(deps: BotFramesDeps<Bot>) {
  let wholeSkippedAt = 0;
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
      const keepsWhole = typeof changed !== "string" && bot.tasks.length <= WHOLE_KEPT_THREADS;
      const whole = keepsWhole || deps.wholeListeners() ? { kind: "bot", bot: { ...deps.wire(bot), ...extra } } : null;
      // Both forms under one number: a second would take another of the replay buffer's places for the same change.
      deps.broadcast(partial, { whole });
      if (!whole) wholeSkippedAt = deps.lastSeq();
    },
    /** A stream that takes only whole frames cannot resume across one that was never built: it loads everything again. */
    resumable: (since: number, threadFrames: boolean): boolean => threadFrames || wholeSkippedAt <= since,
  };
}
