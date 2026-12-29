// Tells paging clients that a bot's conversation was deleted, and remembers it for the fetch-by-id route
// (docs/design/threads-in-sqlite.md, section 13: "A missing thread never means deleted").
//
// It hears the store's own "thread.deleted" change, so every way a bot's conversation is removed is covered, not one
// route. Not covered, on purpose: a room's conversations (the room's frame carries its list whole) and the
// conversations of a deleted bot (`bot.deleted` says it).
//
// The memory is this server run's only. Before a folder keeps deleted rows there is no durable record that a
// conversation existed, so after a restart a deleted one reads as unknown (404), the same as one that never was.

/** The newest deletions kept; an older one reads as unknown. */
const REMEMBERED = 10_000;

export interface ThreadDeletionDeps {
  /** Sends the frame; the event stream gives it only to streams that asked for paged threads and may see the
   * conversation, and cuts `threadIds` down to the ones each viewer could read. */
  broadcast(frame: { kind: "thread.deleted"; botId: string; threadIds: string[] }): void;
  /** A conversation no list ever showed (made ahead and never used): its removal is told to nobody. */
  unlisted?(threadId: string): boolean;
  now?: () => number;
  remembered?: number;
}

export function createThreadDeletions(deps: ThreadDeletionDeps) {
  const now = deps.now ?? Date.now;
  const most = deps.remembered ?? REMEMBERED;
  const gone = new Map<string, { botId: string; at: number }>();
  /** What one delete removed, by bot, until the frames go: a delete of many conversations is one frame, not one each. */
  let pending: Map<string, string[]> | null = null;
  const flush = (): void => {
    const batch = pending;
    pending = null;
    for (const [botId, threadIds] of batch ?? []) deps.broadcast({ kind: "thread.deleted", botId, threadIds });
  };
  return {
    /** Sends what is pending now, instead of once the delete has returned. */
    flush,
    /** The store's change. One without a bot is a room's conversation or a deleted bot's, and is left alone. The
     * frame goes once the delete that made the change has returned. */
    noted(change: { threadId: string; botId?: string }): void {
      if (!change.botId || deps.unlisted?.(change.threadId)) return;
      gone.delete(change.threadId);
      gone.set(change.threadId, { botId: change.botId, at: now() });
      if (gone.size > most) gone.delete(gone.keys().next().value!);
      if (!pending) { pending = new Map(); queueMicrotask(flush); }
      pending.set(change.botId, [...(pending.get(change.botId) ?? []), change.threadId]);
    },
    /** When it went, if this run saw it go from this bot. */
    deletedAt(botId: string, threadId: string): number | undefined {
      const record = gone.get(threadId);
      return record?.botId === botId ? record.at : undefined;
    },
  };
}
