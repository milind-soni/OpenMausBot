import type { GroupRecord } from "../store.ts";
import type { BotRecord } from "../store.ts";
import type { RoomPlanStore } from "../room-plan-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const PLAN_PATH = /^\/api\/groups\/([\w-]+)\/plan(?:\/([a-z0-9][a-z0-9-]{0,63}))?$/;
const READER = { id: "reader", name: "Reader" };

export function createRoomPlanRoutes(deps: {
  group(groupId: string): GroupRecord | null | undefined;
  visible(auth: RequestAuth, groupId: string): boolean;
  plans: RoomPlanStore;
}): RouteHandler {
  return async ({ method, path, res, auth, json }) => {
    if (method !== "GET") return PASS;
    const match = path.match(PLAN_PATH);
    if (!match) return PASS;
    const group = deps.group(match[1]!);
    if (!group || group.dm || !deps.visible(auth, group.id)) return json(res, 404, { error: "no such room" });
    if (!match[2]) return json(res, 200, deps.plans.snapshot(group.id));
    const result = await deps.plans.call(group.id, READER, { action: "read", slug: match[2] });
    return json(res, result.status, result.body);
  };
}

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
