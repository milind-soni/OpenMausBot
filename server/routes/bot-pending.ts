import type { BotPendingItem } from "../../shared/bot-pending.ts";
import type { CheckBacks } from "../host/check-backs.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WaitRecord } from "../waits.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotPendingDeps {
  checkBacks: Pick<CheckBacks, "forBot">;
  waits: { list(botId: string): WaitRecord[] };
  /** Whether the bot exists. */
  known(botId: string): boolean;
  /** The bot whose own conversation this is; a room's conversation has none. */
  botOf(threadId: string): string | undefined;
  /** What this viewer may see, built once per request. */
  visible(auth: RequestAuth): { bot(botId: string): boolean; thread(threadId: string): boolean };
}

/** GET /api/bots/:botId/pending: the bot's check-backs and waits still to come, in its own conversations the viewer sees,
 * soonest first. Read-only. */
export function createBotPendingRoutes(deps: BotPendingDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const match = /^\/api\/bots\/([^/]+)\/pending$/.exec(path);
    if (!match) return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    let botId: string;
    try { botId = decodeURIComponent(match[1]!); } catch { return json(res, 404, { error: "No such bot." }); }
    const visible = deps.visible(auth);
    if (!deps.known(botId) || !visible.bot(botId)) return json(res, 404, { error: "No such bot." });
    const items: BotPendingItem[] = [
      ...deps.checkBacks.forBot(botId).map((record) => ({ kind: "checkBack" as const, id: record.id, threadId: record.threadId, text: record.note, at: record.dueAt })),
      ...deps.waits.list(botId).map((wait) => ({ kind: "wait" as const, id: wait.id, threadId: wait.threadId, text: wait.label, at: wait.expiresAt })),
    ].filter((item) => deps.botOf(item.threadId) === botId && visible.thread(item.threadId)).sort((a, b) => a.at - b.at);
    return json(res, 200, { items });
  };
}
