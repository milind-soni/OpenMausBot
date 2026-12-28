// An ACP prompt as Copilot takes it, and what comes back for it.
import type { MessageOptions, SessionEvent } from "@microsoft/copilot-sdk";

export interface TurnUsage { inputTokens: number; outputTokens: number; totalTokens: number; cachedReadTokens: number }

export interface PromptResult {
  stopReason: "end_turn" | "cancelled";
  usage?: TurnUsage;
  /** The message went into the turn already running, whose own reply is the outcome. */
  _meta?: { copilot: { steered: true } };
}

export function promptMessage(blocks: unknown): Pick<MessageOptions, "prompt" | "attachments"> {
  const list = (Array.isArray(blocks) ? blocks : []) as Array<{ type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }>;
  const text = list.flatMap((block) => block.type === "text" && typeof block.text === "string" && block.text.trim() ? [block.text] : []).join("\n\n");
  const images = list.flatMap((block, index) => block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string"
    ? [{ type: "blob" as const, data: block.data, mimeType: block.mimeType, displayName: `image-${index + 1}` }] : []);
  return { prompt: text || (images.length ? "Look at the attached image." : ""), ...(images.length ? { attachments: images } : {}) };
}

export const noUsage = (): TurnUsage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0 });

/** Counts one model call into a turn's usage. */
export function addUsage(usage: TurnUsage, { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0 }: Extract<SessionEvent, { type: "assistant.usage" }>["data"]): void {
  usage.inputTokens += inputTokens;
  usage.outputTokens += outputTokens;
  usage.totalTokens += inputTokens + outputTokens;
  usage.cachedReadTokens += cacheReadTokens;
}
