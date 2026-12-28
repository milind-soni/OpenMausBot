import type { BotPendingItem, PendingOnCalendar } from "../../shared/bot-pending.ts";
import type { CheckBacks } from "../host/check-backs.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WaitRecord } from "../waits.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotPendingDeps {
  checkBacks: Pick<CheckBacks, "forBot">;
  waits: { list(botId: string): WaitRecord[] };
  /** Every bot's id. */
  bots(): string[];
  /** The bot whose own conversation this is; a room's conversation has none. */
  botOf(threadId: string): string | undefined;
  /** What this viewer may see, built once per request. */
  visible(auth: RequestAuth): { bot(botId: string): boolean; thread(threadId: string): boolean };
}

/** The bot's check-backs and waits still to come, in its own conversations the viewer sees, soonest first. */
function pendingFor(deps: BotPendingDeps, botId: string, visible: ReturnType<BotPendingDeps["visible"]>): BotPendingItem[] {
  return [
    ...deps.checkBacks.forBot(botId).map((record) => ({ kind: "checkBack" as const, id: record.id, threadId: record.threadId, text: record.note, at: record.dueAt })),
    ...deps.waits.list(botId).map((wait) => ({ kind: "wait" as const, id: wait.id, threadId: wait.threadId, text: wait.label, at: wait.expiresAt })),
  ].filter((item) => deps.botOf(item.threadId) === botId && visible.thread(item.threadId)).sort((a, b) => a.at - b.at);
}

/** GET /api/bots/:botId/pending: one bot's pending items, for its side panel. GET /api/pending: those of every bot the
 * viewer sees, each with its bot, for the Automations calendar. Read-only. */
export function createBotPendingRoutes(deps: BotPendingDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path === "/api/pending") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const visible = deps.visible(auth);
      const items: PendingOnCalendar[] = deps.bots().filter((botId) => visible.bot(botId))
        .flatMap((botId) => pendingFor(deps, botId, visible).map((item) => ({ ...item, botId }))).sort((a, b) => a.at - b.at);
      return json(res, 200, { items });
    }
    const match = /^\/api\/bots\/([^/]+)\/pending$/.exec(path);
    if (!match) return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    let botId: string;
    try { botId = decodeURIComponent(match[1]!); } catch { return json(res, 404, { error: "No such bot." }); }
    const visible = deps.visible(auth);
    if (!deps.bots().includes(botId) || !visible.bot(botId)) return json(res, 404, { error: "No such bot." });
    return json(res, 200, { items: pendingFor(deps, botId, visible) });
  };
}
