import type { ServerResponse } from "node:http";
import type { ResolvedSender } from "../../shared/wire.ts";
import { queuedSteerSenders, reorderSteeredMessages } from "../steer-queue.ts";

export interface BotQueueReorderContext {
  res: ServerResponse;
  json: (res: ServerResponse, status: number, data: unknown) => void;
  botId: string;
  body: Record<string, unknown> | null | undefined;
  requirePinnedClientThread: (botId: string, threadId?: string) => void;
  requestedTaskBot: (botId: string, threadId?: string) => { id: string; threadId: string };
  removeRefusal: (threadId: string, sender?: ResolvedSender) => string | null;
}

export function handleBotQueueReorder(ctx: BotQueueReorderContext): void {
  const rawIds = ctx.body?.queueIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || !rawIds.every((id) => typeof id === "string" && id.trim().length > 0)) {
    ctx.json(ctx.res, 400, { error: "queueIds must be a non-empty list of unique queue ids" });
    return;
  }
  const queueIds = rawIds.map((id) => id.trim());
  if (new Set(queueIds).size !== queueIds.length) {
    ctx.json(ctx.res, 400, { error: "queueIds must be a non-empty list of unique queue ids" });
    return;
  }
  const threadId = ctx.body?.threadId;
  if (threadId !== undefined && (typeof threadId !== "string" || !threadId.trim())) {
    ctx.json(ctx.res, 400, { error: "threadId must be a non-empty string" });
    return;
  }
  ctx.requirePinnedClientThread(ctx.botId, threadId);
  const bot = ctx.requestedTaskBot(ctx.botId, threadId);
  const waiting = queuedSteerSenders(bot.id, bot.threadId);
  if (!waiting) {
    ctx.json(ctx.res, 404, { error: "no such queued message" });
    return;
  }
  for (const item of waiting) {
    const notYours = ctx.removeRefusal(bot.threadId, item.sender);
    if (notYours) {
      ctx.json(ctx.res, 403, { error: notYours, code: "queued_not_yours" });
      return;
    }
  }
  if (!reorderSteeredMessages(bot.id, bot.threadId, queueIds)) {
    ctx.json(ctx.res, 404, { error: "no such queued message" });
    return;
  }
  ctx.json(ctx.res, 200, { ok: true, threadId: bot.threadId });
}
