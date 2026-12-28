import { messageTextRefusal } from "../message-text.ts";
import type { OneOnOneGoals } from "../host/one-on-one-goals.ts";
import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ACTIONS = new Set(["create", "update", "complete"]);

export function createInternalGoalRoutes(deps: {
  from: BotRecord;
  fromThreadId: string;
  ownsThread(botId: string, threadId: string): boolean;
  room(threadId: string): boolean;
  refuse(botId: string, threadId: string): { status: number; body: Record<string, unknown> } | null;
  goals: Pick<OneOnOneGoals, "start" | "update" | "complete" | "current">;
  readBody(): Promise<unknown>;
}): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || path !== "/api/internal/goal") return PASS;
    if (!deps.ownsThread(deps.from.id, deps.fromThreadId)) {
      return json(res, 403, { error: "source conversation does not belong to sender" });
    }
    if (deps.room(deps.fromThreadId)) {
      return json(res, 400, { error: "goal works in a one-on-one chat. In a room, the person starts Finish together from the composer." });
    }
    const body = await deps.readBody() as { action?: unknown; goal?: unknown; detail?: unknown } | null;
    const action = typeof body?.action === "string" ? body.action.trim().toLowerCase() : "";
    if (!ACTIONS.has(action)) {
      return json(res, 400, { error: 'goal needs action: create, update or complete. Example: {"action":"create","goal":"Finish the integration work and pass acceptance"}' });
    }
    try {
      if (action === "create" || action === "update") {
        const textRefused = messageTextRefusal(body?.goal);
        if (textRefused) return json(res, 400, { error: textRefused });
        const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
        if (!goal) {
          return json(res, 400, { error: `goal ${action} needs goal: the acceptance line for this conversation.` });
        }
        if (action === "create") {
          const refused = deps.refuse(deps.from.id, deps.fromThreadId);
          if (refused) return json(res, refused.status, refused.body);
          deps.goals.start(deps.from.id, deps.fromThreadId, goal, { byBot: true });
          const live = deps.goals.current(deps.fromThreadId);
          return json(res, 200, { action, goal: live?.goal ?? goal, turnCount: live?.turnCount ?? 0, maxTurns: live?.maxTurns ?? 0, status: "working" });
        }
        const live = deps.goals.update(deps.fromThreadId, goal);
        return json(res, 200, { action, goal: live.goal, turnCount: live.turnCount, maxTurns: live.maxTurns, status: "working" });
      }
      if (body?.detail != null && typeof body.detail !== "string") {
        return json(res, 400, { error: "goal complete takes detail as a short note, or leave it out." });
      }
      const detail = typeof body?.detail === "string" && body.detail.trim() ? body.detail.trim() : "Completed.";
      const live = deps.goals.current(deps.fromThreadId);
      if (!deps.goals.complete(deps.fromThreadId, detail) || !live) {
        return json(res, 409, { error: "no live goal in this conversation. Create one with action create first." });
      }
      return json(res, 200, { action, goal: live.goal, status: "completed", detail });
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
      const message = error instanceof Error ? error.message : String(error);
      return json(res, status, { error: message });
    }
  };
}
