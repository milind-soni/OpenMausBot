// The agents catalog's goal tool: a bot creates, updates or completes the Work until done goal on this one-on-one chat.
import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const GOAL_TOOL = "goal";

const ACTIONS = ["create", "update", "complete"] as const;

export async function callGoalTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) {
    return { text: 'goal needs action: create, update or complete. Example: {"action":"create","goal":"Finish the integration work and pass acceptance"}', isError: true };
  }
  if ((action === "create" || action === "update") && (typeof args.goal !== "string" || !args.goal.trim())) {
    return { text: `goal ${action} needs goal: the acceptance line for this conversation. Example: {"action":"${action}","goal":"Finish the integration work and pass acceptance"}`, isError: true };
  }
  if (args.detail != null && typeof args.detail !== "string") {
    return { text: "goal complete takes detail as a short note, or leave it out.", isError: true };
  }
  const r = await context.client.api("/api/internal/goal", {
    method: "POST",
    body: JSON.stringify({
      fromBotId: context.botId,
      fromThreadId: context.threadId,
      action,
      ...(typeof args.goal === "string" ? { goal: args.goal } : {}),
      ...(typeof args.detail === "string" ? { detail: args.detail } : {}),
    }),
  });
  if (r.error) return { text: `Couldn't ${action} the goal: ${String(r.error)}`, isError: true };
  if (action === "create") {
    return { text: `Started this conversation's goal: ${String(r.goal)}. It stays on the Goals card with a turn counter. Work toward it; call goal with action complete only when the deliverable is in the conversation.` };
  }
  if (action === "update") {
    return { text: `Updated this conversation's goal to: ${String(r.goal)}.` };
  }
  return { text: `Marked this conversation's goal completed: ${String(r.goal)}.` };
}

export const GOAL_TOOL_DEFINITION = {
  name: GOAL_TOOL,
  description:
    "create, update or complete this goal.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["create", "update", "complete"] },
      goal: { type: "string", description: "create or update: what to finish." },
      detail: { type: "string", description: "complete: short note of what is done." },
    },
    required: ["action"],
  },
};
