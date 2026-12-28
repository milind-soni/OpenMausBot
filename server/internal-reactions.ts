import type { BotRecord, GroupRecord, Message } from "./store.ts";
import { normalizeReaction, type Reaction } from "../shared/reactions.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";
import type { Reactor } from "./reactions.ts";

type Eligibility = { ok: true } | { ok: false; status: number; error: string };

export function createInternalReactionRoutes(deps: {
  group(threadId: string): GroupRecord | null | undefined;
  eligible(bot: BotRecord, group: GroupRecord, threadId: string): Eligibility;
  note(input: { threadId: string; messageId: string; emoji: Reaction; reactor: Reactor; on: boolean }): { message: Message; changed: boolean };
}) {
  return async ({ method, path, req, res, json, readBody, bot, threadId, requireActive }: {
    method: string;
    path: string;
    req: Parameters<RouteHandler>[0]["req"];
    res: Parameters<RouteHandler>[0]["res"];
    json: Parameters<RouteHandler>[0]["json"];
    readBody: Parameters<RouteHandler>[0]["readBody"];
    bot: BotRecord;
    threadId: string;
    requireActive(): void;
  }) => {
    if (method !== "POST" || path !== "/api/internal/reactions") return PASS;
    const body = await readBody(req);
    const messageId = typeof body?.messageId === "string" ? body.messageId : "";
    const emoji = normalizeReaction(body?.emoji);
    if (!messageId || !emoji) return json(res, 400, { error: "react needs message_id and a supported emoji" });
    if (typeof body.on !== "boolean") return json(res, 400, { error: "on must be true or false" });
    const group = deps.group(threadId);
    if (!group) return json(res, 400, { error: "bot reactions are only available in the current room" });
    const eligibility = deps.eligible(bot, group, threadId);
    if (!eligibility.ok) return json(res, eligibility.status, { error: eligibility.error });
    requireActive();
    try {
      const { message, changed } = deps.note({ threadId, messageId, emoji, reactor: { by: bot.id, name: bot.name }, on: body.on });
      return json(res, 200, { message, changed });
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status !== "number") throw error;
      return json(res, status, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}
