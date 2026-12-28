import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const MEETING_WORK_TOOL = "meeting_work";
export const MEETING_WORK_TOOL_NAMES = new Set([MEETING_WORK_TOOL]);

export async function callMeetingWorkTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = String(args.action ?? "");
  if (action !== "take" && action !== "drop") return { text: "meeting_work action must be take or drop.", isError: true };
  if (typeof args.title !== "string" || !args.title.trim()) return { text: "meeting_work needs a title.", isError: true };
  const { ok, body } = await context.client.apiResponse("/api/internal/meeting-work", {
    method: "POST",
    body: JSON.stringify({ action, title: args.title, ...(typeof args.details === "string" ? { details: args.details } : {}) }),
  });
  return { text: JSON.stringify(body), ...(!ok ? { isError: true } : {}) };
}

export const MEETING_WORK_TOOL_DEFINITION = {
  name: MEETING_WORK_TOOL,
  description: "Save work the person gave you in this meeting. take saves one piece; it starts in its own thread when the meeting ends, never during it. drop removes a piece you saved, by its title. Call take before you agree to do something; a promise you did not save is not kept.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["take", "drop"] },
      title: { type: "string", maxLength: 80, description: "The work in a few words." },
      details: { type: "string", maxLength: 600, description: "What the person asked for, so you can start without the meeting." },
    },
    required: ["action", "title"],
  },
};
