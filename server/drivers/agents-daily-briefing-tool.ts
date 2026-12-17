import { runDailyBriefing, type DailyBriefingOptions } from "../daily-briefing.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const DAILY_BRIEFING_TOOL = "daily_briefing";

export async function callDailyBriefingTool(_args: Json, _context: ToolCallContext, options: DailyBriefingOptions = {}): Promise<ToolCallResult> {
  const run = await runDailyBriefing({
    ...options,
    log: options.log ?? ((entry) => {
      if (entry.status !== "ok") console.warn(`[daily_briefing] step=${entry.step} tool=${entry.tool} status=${entry.status} attempt=${entry.attempt} retries=${entry.retries}/${entry.maxRetries} error=${entry.error ?? ""}`);
    }),
  });
  return { text: run.output };
}

export const DAILY_BRIEFING_TOOL_DEFINITION = {
  name: DAILY_BRIEFING_TOOL,
  description:
    "Deterministic headless daily briefing: weather (NWS API) and local jobs (direct-HTTP feeds/APIs), with timeouts, 2 retries with backoff, strict payload validation and SUCCESS/PARTIAL/FAILED status banners. Never call computer_get_window_state, computer_list_windows, computer_get_desktop_state, computer_click or computer_launch_app for web/API data tasks. Deliver the returned status and text: keep [PARTIAL: ...] banners; on FAILED report diagnostics; do not claim success.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
};
