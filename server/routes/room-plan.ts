import type { GroupRecord } from "../store.ts";
import type { BotRecord } from "../store.ts";
import type { RoomPlanStore } from "../room-plan-store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createInternalRoomPlanRoutes(deps: {
  group(threadId: string): GroupRecord | null | undefined;
  plans: RoomPlanStore;
  handoffWritten(threadId: string, botId: string): void;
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
    if (method !== "POST" || path !== "/api/internal/room-plan") return PASS;
    const group = deps.group(threadId);
    if (!group || group.dm || !group.memberIds.includes(bot.id)) return json(res, 403, { error: "room_plan is only available to a member bot in its current non-DM room." });
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "room_plan needs a JSON object." });
    requireActive();
    const result = await deps.plans.call(group.id, { id: bot.id, name: bot.name }, body as Record<string, unknown>);
    const action = (body as Record<string, unknown>).action;
    if (result.status === 200 && result.body.kind === "handoff" && (action === "write" || action === "append")) deps.handoffWritten(threadId, bot.id);
    return json(res, result.status, result.body);
  };
}
