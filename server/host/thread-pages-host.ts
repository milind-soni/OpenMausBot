// Paged conversation lists, as the server wires them: the routes, what keeps an idle conversation in the first page,
// the "thread.deleted" frame with the streams that asked for it, and the streams whose bot frames leave finished
// automation runs out (docs/design/threads-in-sqlite.md, section 13).
import type { ThreadListGuards, WireBot } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { activeFlippedRegistry } from "../registry-dual.ts";
import type { RequestAuth } from "../request-auth.ts";
import { asksForActiveRuns, asksForThreadPages, createThreadPageRoutes } from "../routes/thread-pages.ts";
import type { BotRecord, Store } from "../store.ts";
import { withoutFinishedRuns, type PageableTask } from "../thread-paging.ts";
import { createThreadDeletions } from "./thread-deletions.ts";

export interface ThreadPagesHostDeps {
  store: Pick<Store, "bot" | "taskByThread">;
  broadcast(frame: Record<string, unknown>): void;
  wireBot(bot: BotRecord, onlyThreadId?: string): WireBot;
  visibleFor(auth: RequestAuth): VisibleSet;
  /** A conversation no list ever showed: made ahead and never used. */
  unlisted(threadId: string): boolean;
  /** A turn is about to start in it. One already running shows on the conversation itself (`busy`). */
  claimed(threadId: string): boolean;
  /** The conversations where handed work is parked on a person's answer. A card resting on the person, and work
   * waiting on teammates, show on the conversation itself (`activity`, `waitingForTeammates`). */
  awaitingAnswer(): Iterable<string>;
  /** The bot's conversations with a check-back or a wait armed. */
  armedThreads(botId: string): Iterable<string>;
}

export function createThreadPagesHost(deps: ThreadPagesHostDeps) {
  const deletions = createThreadDeletions({ broadcast: deps.broadcast, unlisted: deps.unlisted });
  // This run's memory first. A folder that keeps deleted rows (a flipped one) also answers after a restart: the row
  // is there, marked deleted, so the conversation reads as deleted and not as one that never was.
  const deletedAt = (botId: string, threadId: string): number | undefined =>
    deletions.deletedAt(botId, threadId) ?? activeFlippedRegistry()?.deletedThreadAt({ kind: "bot", id: botId }, threadId);
  const paging = new WeakSet<object>();
  const activeRuns = new WeakSet<object>();
  /** Made afresh for every request, so a guard that began a moment ago holds. Each set is built once, on first use: a
   * list of eleven thousand conversations asks about most of them. */
  const guardsFor = (botId: string): ThreadListGuards => {
    let armed: Set<string> | undefined;
    let parked: Set<string> | undefined;
    return {
      running: { has: (threadId) => deps.claimed(threadId) },
      waiting: { has: (threadId) => (parked ??= new Set(deps.awaitingAnswer())).has(threadId) },
      armed: { has: (threadId) => (armed ??= new Set(deps.armedThreads(botId))).has(threadId) },
    };
  };
  return {
    guardsFor,
    routes: createThreadPageRoutes({ store: deps.store, visibleFor: deps.visibleFor, wireBot: deps.wireBot, guardsFor, deletedAt }),
    /** The store's "thread.deleted" change. */
    noted: deletions.noted,
    /** An event stream as it opens: it pages its lists if its request says so. */
    opened(stream: object, url: URL): void {
      if (asksForThreadPages(url)) paging.add(stream);
      if (asksForActiveRuns(url)) activeRuns.add(stream);
    },
    /** Sends the deletions noted so far now. Called ahead of the bot's own frame after a delete: a stream that gets
     * finished runs left out must hear what is gone before a list that merely lacks it. */
    tellDeletions: deletions.flush,
    /** Whether a stream is sent a frame of this kind: "thread.deleted" goes only to streams that hold partial lists, so
     * every other client's stream is as it was. */
    takes: (stream: object, kind: string): boolean => kind !== "thread.deleted" || paging.has(stream) || activeRuns.has(stream),
    /** A whole bot frame, already narrowed to the stream's viewer, without the finished runs that stream does not take;
     * null when it goes as it is. A frame of changed threads alone names what changed and is never cut. */
    cut(stream: object, payload: Record<string, unknown>): Record<string, unknown> | null {
      if (payload.kind !== "bot" || payload.tasksPartial === true || !activeRuns.has(stream)) return null;
      const bot = payload.bot as { id: string; threadId?: string; mainThreadId?: string; tasks?: PageableTask[] };
      const cut = bot.tasks && withoutFinishedRuns(bot.tasks, { keep: [bot.threadId, bot.mainThreadId], guards: guardsFor(bot.id) });
      return cut ? { ...payload, bot: { ...bot, ...cut } } : null;
    },
  };
}
