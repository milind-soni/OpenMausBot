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
    name: "wait_until",
    // Short on purpose: it rides every turn. Its result says when the condition already holds, when this computer cannot
    // check files or programs, and when My Cloud's sleep can delay the message.
    description:
      `Notify this chat. No AI runs while you wait. Hours (default ${WAIT_HOURS.default}, 1-${WAIT_HOURS.max}). Never re-check on a timer or wake yourself to poll.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        label: { type: "string", maxLength: 120, description: 'A noun phrase in the person\'s words, e.g. "the build".' },
        kind: {
          type: "string",
          enum: [...WAIT_KINDS],
          description: "url_* uses url and text, file_* path, process_* name or pid, bot_idle bot id or name. thread_idle: thread (id from list_threads) has nothing running or queued. thread_settled pins another thread’s current request or the request id given. Input waits stay pending.",
        },
        url: { type: "string" },
        text: { type: "string" },
        path: { type: "string" },
        process: { type: "string" },
        bot: { type: "string" },
        others: { type: "array", minItems: 1, maxItems: 9, items: { type: "object", properties: { thread: { type: "string" }, request: { type: "string" } }, required: ["thread"], additionalProperties: false } },
        match: { type: "string", enum: ["all", "any"] },
        thread: { type: "string" },
        request: { type: "string" },
        outcome: { type: "string", enum: ["settled", "succeeded"], description: "settled includes failure and cancellation." },
        automation_id: { type: "string", description: "Deliver wait.fired to your script instead of follow_up." },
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
    description: "Your waits in this chat that have not ended.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "cancel_wait",
    description: "Stop a wait by id from list_waits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
    },
  },
  {
    name: "automation_event",
    description: "Run your event script. Reuse id on retry. For future conditions use wait_until.",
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
];
