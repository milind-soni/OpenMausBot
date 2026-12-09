// The agents catalog's read-only looks at other bots: one bot's standing instructions, memory and automations, or every
// scheduled automation across the bots the person can see. The internal route
// (server/routes/internal-bot-read.ts) decides what may be read; nothing here writes.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const INSPECT_BOT_PROFILE_TOOL = "inspect_bot_profile";
export const ALL_BOT_AUTOMATIONS_TOOL = "all_bot_automations";
export const BOT_READ_TOOL_NAMES: ReadonlySet<string> = new Set([INSPECT_BOT_PROFILE_TOOL, ALL_BOT_AUTOMATIONS_TOOL]);

const NEEDS_ID = `${INSPECT_BOT_PROFILE_TOOL} needs bot_id: the exact id from list_bots. For every bot at once, call ${ALL_BOT_AUTOMATIONS_TOOL}.`;

export async function callBotReadTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const botId = typeof args.bot_id === "string" ? args.bot_id.trim() : "";
  if (name === INSPECT_BOT_PROFILE_TOOL && !botId) return { text: NEEDS_ID, isError: true };
  const path = name === INSPECT_BOT_PROFILE_TOOL ? `/api/internal/bot-read?bot_id=${encodeURIComponent(botId)}` : "/api/internal/all-routines";
  const { ok, body } = await context.client.apiResponse(path);
  if (!ok) return { text: String(body.error ?? "That could not be read. Try again."), isError: true };
  // A bot that is off limits is an answer, not a failed call: the bot says the one line and moves on.
  return { text: typeof body.refused === "string" ? body.refused : JSON.stringify(body) };
}

export const BOT_READ_TOOL_DEFINITIONS = [
  {
    name: INSPECT_BOT_PROFILE_TOOL,
    description:
      "Read-only: another bot's standing instructions, memory notes and automations, in any department, when the person asks about that bot. Nothing is changed. A bot that is off limits comes back as one line naming it and saying why, never its content.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        bot_id: { type: "string", maxLength: 128, description: "The exact id from list_bots." },
      },
      required: ["bot_id"],
    },
  },
  {
    name: ALL_BOT_AUTOMATIONS_TOOL,
    description:
      "Read-only: every scheduled automation across all the bots this person can see, in one list: which bot, its name, when it runs and whether it is on. Nothing is changed and no instructions or memory come back; for one bot's, use inspect_bot_profile.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];
