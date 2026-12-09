// A bot's conversations in pages: the list, title search, the unread total and one conversation by id
// (docs/design/threads-in-sqlite.md, section 13, "Lists and paging"). No client calls these yet.
//
// Who reaches them: an owner or admin session only. They are in neither the client allow-list (request-auth.ts) nor
// the phone sidecar's list, so a member gets 403 and a phone gets no route.
//
// Every answer is cut from the bot exactly as this viewer's snapshot (`GET /api/bots`) shows it, so the list, the
// search, the unread total and the fetch by id cannot disagree with the snapshot about which conversations there are,
// what they are called or which are unread.
import type { ThreadListGuards, WireBot, WireTask } from "../../shared/wire.ts";
import { parseThreadCursor } from "../../shared/wire.ts";
import { memberBot, type VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { DEFAULT_THREAD_PAGE_LIMIT, listPagedThreads, unreadThreadTotals, type PagedThreadState } from "../thread-paging.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

/** `?threads=page` on a request for the snapshot or the event stream: the client pages its conversation lists. */
export const asksForThreadPages = (url: URL): boolean => url.searchParams.get("threads") === "page";

/** The bot as one viewer's snapshot carries it: narrowed to the conversations they may read, each as they see it. */
export function narrowedBot(wired: WireBot, visible: VisibleSet): WireBot & { tasks: WireTask[] } {
  return memberBot({ ...wired, tasks: wired.tasks ?? [] }, visible);
}

export interface ThreadPageRouteDeps {
  store: Pick<Store, "bot">;
  visibleFor(auth: RequestAuth): VisibleSet;
  /** The bot as the snapshot wires it, before any narrowing: without conversations kept out of every list. */
  wireBot(bot: BotRecord): WireBot;
  /** What keeps an idle conversation of this bot open, beyond what each conversation says of itself. */
  guardsFor?(botId: string): ThreadListGuards;
  /** When this conversation of the bot was deleted, if this server run saw it go. */
  deletedAt?(botId: string, threadId: string): number | undefined;
  now?: () => number;
}

const STATES: ReadonlySet<string> = new Set<PagedThreadState>(["open", "settled", "archived"]);

export function createThreadPageRoutes(deps: ThreadPageRouteDeps): RouteHandler {
  const now = deps.now ?? Date.now;

  return async ({ res, url, path, method, auth, json }: RouteContext) => {
    if (method !== "GET") return PASS;
    const m = path.match(/^\/api\/bots\/([\w-]+)\/threads(?:\/([\w-]+))?$/);
    if (!m) return PASS;
    const visible = deps.visibleFor(auth);
    const bot = deps.store.bot(m[1]!);
    if (!bot || !visible.bot(bot.id)) return json(res, 404, { error: "no such bot" });
    const tasks = narrowedBot(deps.wireBot(bot), visible).tasks;
    const threadId = m[2];

    if (threadId === "unread") return json(res, 200, unreadThreadTotals(tasks));

    if (threadId !== undefined) {
      const thread = tasks.find((task) => task.threadId === threadId);
      if (thread) return json(res, 200, { thread });
      // Deleted is said only of a conversation this viewer could have read, and only while this run remembers it.
      const deletedAt = visible.hides(threadId) ? undefined : deps.deletedAt?.(bot.id, threadId);
      if (deletedAt !== undefined) return json(res, 410, { status: "deleted", threadId, deletedAt });
      return json(res, 404, { error: "no such thread" });
    }

    const state = url.searchParams.get("state");
    if (state !== null && !STATES.has(state)) return json(res, 400, { error: "state must be open, settled, or archived" });
    const rawBefore = url.searchParams.get("before");
    const before = rawBefore ? parseThreadCursor(rawBefore) : null;
    if (rawBefore && !before) return json(res, 400, { error: "before must be the nextBefore of an earlier page" });
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? DEFAULT_THREAD_PAGE_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1) return json(res, 400, { error: "limit must be a positive integer" });
    return json(res, 200, listPagedThreads(tasks, {
      ...(state === null ? {} : { state: state as PagedThreadState }),
      before,
      limit,
      query: url.searchParams.get("q"),
      now: now(),
      guards: deps.guardsFor?.(bot.id),
    }));
  };
}
