// Paged thread list, fetch-by-id, title search, and unread total routes (docs/design/threads-in-sqlite.md, section 13, PR 18).
import type { WireTask } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import {
  DEFAULT_THREAD_PAGE_LIMIT,
  listPagedThreads,
  parseBeforeCursor,
  unreadThreadTotals,
  type PagedThreadState,
  type ThreadPagingGuards,
} from "../thread-paging.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface ThreadPageRouteDeps {
  store: Pick<Store, "bot" | "tasks" | "taskByThread">;
  visibleFor(auth: RequestAuth): VisibleSet;
  wireTask(task: TaskRecord, botModel: BotRecord["modelSelection"]): WireTask;
  guardsFor?(botId: string): ThreadPagingGuards;
  now?: () => number;
}

const VALID_STATES = new Set<PagedThreadState>(["open", "settled", "archived"]);

export function createThreadPageRoutes(deps: ThreadPageRouteDeps): RouteHandler {
  const { store } = deps;
  const now = deps.now ?? Date.now;

  return async ({ res, url, path, method, auth, json }: RouteContext) => {
    if (method !== "GET") return PASS;

    let m = path.match(/^\/api\/bots\/([\w-]+)\/threads\/unread$/);
    if (m) {
      const visible = deps.visibleFor(auth);
      const bot = store.bot(m[1]!);
      if (!bot || !visible.bot(bot.id)) return json(res, 404, { error: "no such bot" });
      const tasks = store.tasks(bot.id).filter((t) => visible.thread(t.threadId));
      return json(res, 200, unreadThreadTotals(tasks));
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/threads$/);
    if (m) {
      const visible = deps.visibleFor(auth);
      const bot = store.bot(m[1]!);
      if (!bot || !visible.bot(bot.id)) return json(res, 404, { error: "no such bot" });
      const rawState = url.searchParams.get("state");
      if (rawState !== null && !VALID_STATES.has(rawState as PagedThreadState)) {
        return json(res, 400, { error: "state must be open, settled, or archived" });
      }
      const before = parseBeforeCursor(url.searchParams.get("before"));
      if (before === "invalid") {
        return json(res, 400, { error: "before must be <order_at>,<seq>" });
      }
      const rawLimit = url.searchParams.get("limit");
      let limit = DEFAULT_THREAD_PAGE_LIMIT;
      if (rawLimit !== null) {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1) return json(res, 400, { error: "limit must be a positive integer" });
        limit = parsed;
      }
      const query = url.searchParams.get("q");
      const tasks = store.tasks(bot.id).filter((t) => visible.thread(t.threadId));
      const page = listPagedThreads(tasks, {
        state: (rawState as PagedThreadState | null) ?? undefined,
        before,
        limit,
        query,
        now: now(),
        guards: deps.guardsFor?.(bot.id),
      });
      return json(res, 200, {
        ...page,
        threads: page.threads.map((task) => deps.wireTask(task, bot.modelSelection)),
      });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/threads\/([\w-]+)$/);
    if (m) {
      const visible = deps.visibleFor(auth);
      const bot = store.bot(m[1]!);
      if (!bot || !visible.bot(bot.id)) return json(res, 404, { error: "no such bot" });
      const threadId = m[2]!;
      if (!visible.thread(threadId)) return json(res, 404, { error: "no such thread" });
      const task = store.taskByThread(bot.id, threadId);
      if (!task) return json(res, 404, { error: "no such thread" });
      const deletedAt = (task as { deletedAt?: number }).deletedAt;
      if (deletedAt !== undefined) return json(res, 410, { status: "deleted", threadId, deletedAt });
      return json(res, 200, { thread: deps.wireTask(task, bot.modelSelection) });
    }

    return PASS;
  };
}
