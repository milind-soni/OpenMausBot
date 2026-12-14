import { WAIT_HOURS, WAIT_KINDS } from "../../shared/waits.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

const WAITS = "/api/internal/waits";
export const WAIT_TOOL_NAMES: ReadonlySet<string> = new Set(["wait_until", "list_waits", "cancel_wait", "automation_event"]);

export async function callWaitTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } =
    name === "list_waits"
      ? await context.client.apiResponse(WAITS)
      : await context.client.apiResponse(name === "automation_event" ? "/api/internal/automations/events" : name === "cancel_wait" ? `${WAITS}/cancel` : WAITS, { method: "POST", body: JSON.stringify(args) });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The wait did not go through. Try again shortly."), isError: true };
}

export const WAIT_TOOL_DEFINITIONS = [
  {
    name: "automation_event",
    description: "Deliver an event to your approved event-only code automation. Same id means the same event: reuse it on retries. No AI unless the script sends. Use wait_until with automation_id for future conditions instead of repeatedly calling this.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        automation_id: { type: "string" },
        id: { type: "string", maxLength: 128 },
        type: { type: "string", maxLength: 128 },
        data: { type: "object", additionalProperties: true },
      },
      required: ["automation_id", "id", "type"],
    },
  },
  {
    name: "wait_until",
    // Short on purpose: it rides every turn. Its result says when the condition already holds, when this computer cannot
    // check files or programs, and when My Cloud's sleep can delay the message.
    description:
      `Tell the person in this chat when something happens. No AI runs while you wait. Ends after hours (default ${WAIT_HOURS.default}, 1-${WAIT_HOURS.max}).`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        label: { type: "string", maxLength: 120, description: 'A noun phrase in the person\'s words, e.g. "the build".' },
        kind: {
          type: "string",
          enum: [...WAIT_KINDS],
          description: "url_*: the page at url has or lacks text. file_*: path exists, is gone or changes. process_*: process (name or pid) runs or stops. bot_idle: bot (name or id) finishes its work. thread_settled: an exact request in another thread settles, driven by events, with no polling. Pins the current request when request is omitted; waiting for input does not count as settled.",
        },
        url: { type: "string" },
        text: { type: "string" },
        path: { type: "string" },
        process: { type: "string" },
        bot: { type: "string" },
        others: { type: "array", minItems: 1, maxItems: 9, description: "Additional exact requests for thread_settled.", items: { type: "object", properties: { thread: { type: "string" }, request: { type: "string" } }, required: ["thread"], additionalProperties: false } },
        match: { type: "string", enum: ["all", "any"], description: "Require all requests (default), or any one, including the primary thread." },
        thread: { type: "string", description: "Exact target thread id for thread_settled." },
        request: { type: "string", description: "Target user message id; omitted pins its current request once." },
        outcome: { type: "string", enum: ["settled", "succeeded"], description: "settled includes failure and cancellation; succeeded stops without follow-up on either." },
        automation_id: { type: "string", description: "Run this bot’s approved event automation with a wait.fired event. Its script decides what to do without AI. Choose this or follow_up." },
        follow_up: {
          type: "string",
          maxLength: 2000,
          description: "Only if the person asked for something to be done then: that request, for a run that won't see this chat. You carry it out here.",
        },
        hours: { type: "integer", minimum: 1, maximum: WAIT_HOURS.max },
      },
      required: ["label", "kind"],
    },
  },
  {
    name: "list_waits",
    description: "Your waits in this chat that have not ended (wait_until): id, label, what it checks, when it was made and when it stops.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "cancel_wait",
    description: "Stop one of your waits; its id comes from list_waits or wait_until's answer.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
    },
  },
];
