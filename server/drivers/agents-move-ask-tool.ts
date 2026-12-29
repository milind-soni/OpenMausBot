import { ASK_TO_MOVE_TOOL } from "../../shared/move-ask.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

/** Only in a bot's own chat with its person, for a bot that can move by itself, and never on a Team Cloud. */
export const MOVE_ASK_TOOL_NAMES: ReadonlySet<string> = new Set([ASK_TO_MOVE_TOOL]);

export async function callMoveAskTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/move-asks", { method: "POST", body: JSON.stringify(args) });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The card did not go through. Try again shortly."), isError: true };
}

export const MOVE_ASK_TOOL_DEFINITIONS = [
  {
    name: ASK_TO_MOVE_TOOL,
    description:
      "When the person asks you to move, or says work should go on while the computer you run on is off or closed (\"I'm getting on a plane\", \"move to my cloud\", \"come back to this computer\"); never because a task is long: shows a card to confirm it. Only asks, returns at once. Then end your turn; you carry on there by yourself.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        to: { type: "string", maxLength: 80, description: 'The place they named: its name, or "my cloud", "my server", "home computer", "this computer". Leave out if they named none.' },
        note: { type: "string", maxLength: 500, description: "What you go on with there, for yourself. They read it on the card." },
      },
      required: ["note"],
    },
  },
];
