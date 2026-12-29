// A steered line is in the running turn. The chat says only what the live tool
// report already shows: waiting on that step, or sent mid-turn. It never claims
// the bot has read the line.
import type { Message } from "@/state/store";
import type { LiveStatus } from "@/state/turn-status";
import { t } from "./i18n";
import { turnNowPhrases } from "./live-activity";

const IDLE_LIVE = new Set(["thinking", "reply", "summarizing", "connecting"]);

export function liveToolLabel(status: LiveStatus | null | undefined): string | null {
  if (!status || IDLE_LIVE.has(status.activity)) return null;
  const phrase = turnNowPhrases(status)?.phrases[0]?.trim();
  if (phrase) return phrase;
  const tool = "tool" in status ? status.tool?.trim() : "";
  return tool || null;
}

export function laterBotText(messages: readonly Message[], messageId: string): boolean {
  const at = messages.findIndex((message) => message.id === messageId);
  if (at < 0) return false;
  return messages.slice(at + 1).some((message) => message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim()));
}

export function steerCaption(input: {
  steered?: boolean;
  steerUnconfirmed?: boolean;
  busy: boolean;
  continued: boolean;
  liveTool: string | null;
}): string | null {
  if (!input.steered) return null;
  if (input.steerUnconfirmed) return t("chat.notice.steerUnconfirmed");
  if (input.busy && !input.continued && input.liveTool) {
    return t("chat.steerWaiting", { tool: input.liveTool });
  }
  if (input.busy && !input.continued) return t("chat.steerWaitingPlain");
  return t("chat.sentMidTurn");
}
