// call_phone: the bot rings its owner's phone for a Live call (docs/phone-push.md "Rings"). The server holds every rule
// (whose turn, which phone, the limits) and waits for the answer; the phone shows only the bot's name.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const CALL_PHONE_TOOL_NAMES: ReadonlySet<string> = new Set(["call_phone"]);

export async function callPhoneTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/call-phone", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, reason: args.reason }),
  });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The phone could not be rung."), isError: true };
}

export const CALL_PHONE_TOOL_DEFINITIONS = [
  {
    name: "call_phone",
    description: "Ring the owner's phone to start a Live call with you, for when you need them by voice now: a long task finished, a decision you can't make, a reminder they asked for. Waits up to 35 seconds and says whether they answered, declined or missed it; if not answered, send a message instead.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { reason: { type: "string", description: "Why you are calling, in a few words. It stays in this chat; the phone shows only your name." } },
      required: ["reason"],
    },
  },
];
