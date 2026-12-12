import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const ROOM_PLAN_TOOL = "room_plan";
export const ROOM_PLAN_TOOL_NAMES = new Set([ROOM_PLAN_TOOL]);

export async function callRoomPlanTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = String(args.action ?? "");
  if (!["list", "read", "write", "append", "summary"].includes(action)) {
    return { text: "room_plan action must be list, read, write, append or summary.", isError: true };
  }
  if (action === "summary" && typeof args.summary !== "string") {
    return { text: "room_plan summary needs a string summary.", isError: true };
  }
  const { ok, body } = await context.client.apiResponse("/api/internal/room-plan", {
    method: "POST",
    body: JSON.stringify({ ...args, action }),
  });
  return { text: JSON.stringify(body), ...(!ok ? { isError: true } : {}) };
}

export const ROOM_PLAN_TOOL_DEFINITION = {
  name: ROOM_PLAN_TOOL,
  description: "Maintain this room's shared versioned Markdown plan. list shows its summary and pages; read gets content and revision. write needs base_revision (omit only to create); on 409 merge the returned current content and retry. append needs no revision. summary uses summary_revision as base_revision. Pages cap at 4096 UTF-8 bytes, handoffs 2048; split with continues_from. Before a reset or model change, write a concise kind=handoff page with progress, next steps and must-not-forget context.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["list", "read", "write", "append", "summary"] },
      slug: { type: "string", description: "Page id: lowercase letters, digits or hyphens." },
      title: { type: "string", maxLength: 120 },
      kind: { type: "string", enum: ["plan", "handoff"], description: "Default plan; immutable." },
      content: { type: "string" },
      base_revision: { type: "string", description: "Revision read; required for updates." },
      continues_from: { type: "string", description: "Existing page this new page continues." },
      summary: { type: "string", maxLength: 600, description: "One paragraph, at most 600 characters." },
    },
    required: ["action"],
  },
};
