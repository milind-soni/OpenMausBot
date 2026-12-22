import {
  AGENT_SESSION_MAX_MESSAGES,
  AGENT_SESSION_MAX_TEXT_BYTES,
  type AgentSessionMessage,
} from "./types.ts";
import { utf8ByteLength } from "./io.ts";

export function messageWeightBytes(message: AgentSessionMessage): number {
  let bytes = message.text ? utf8ByteLength(message.text) : 0;
  if (message.tool) {
    bytes += utf8ByteLength(message.tool.name);
    if (message.tool.input) bytes += utf8ByteLength(message.tool.input);
    if (message.tool.output) bytes += utf8ByteLength(message.tool.output);
    if (message.tool.summary) bytes += utf8ByteLength(message.tool.summary);
  }
  return bytes;
}

export function toPublicMessage(message: AgentSessionMessage): AgentSessionMessage {
  return {
    role: message.role,
    kind: message.kind,
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.tool === undefined ? {} : { tool: message.tool }),
    ...(message.importedCompaction === undefined ? {} : { importedCompaction: message.importedCompaction }),
    at: message.at,
  };
}

export interface BudgetedTranscript {
  messages: AgentSessionMessage[];
  truncated: boolean;
  /** True when post-compaction messages had text but even the newest message exceeded the byte budget. */
  oversized: boolean;
  empty: boolean;
}

/**
 * Slices a linear transcript to what follows its latest compaction boundary, then keeps the newest items
 * fitting within the message count and UTF-8 byte caps.
 */
export function applyTranscriptBudget(
  lines: readonly AgentSessionMessage[],
  options: {
    maxMessages?: number;
    maxTextBytes?: number;
    priorTruncated?: boolean;
  } = {},
): BudgetedTranscript {
  const maxMessages = options.maxMessages ?? AGENT_SESSION_MAX_MESSAGES;
  const maxTextBytes = options.maxTextBytes ?? AGENT_SESSION_MAX_TEXT_BYTES;
  const lastBoundary = lines.findLastIndex((line) => line.kind === "compaction");
  const after = lastBoundary >= 0 ? lines.slice(lastBoundary + 1) : lines;
  if (!after.some((line) => line.kind === "text")) {
    return { messages: [], truncated: Boolean(options.priorTruncated), oversized: false, empty: true };
  }
  const cap = lastBoundary >= 0 ? Math.max(0, maxMessages - 1) : maxMessages;
  let bytes = 0;
  let from = after.length;
  let truncated = Boolean(options.priorTruncated);
  for (let index = after.length - 1; index >= 0; index -= 1) {
    const line = after[index]!;
    const size = messageWeightBytes(line);
    if (after.length - index > cap || bytes + size > maxTextBytes) {
      truncated = true;
      break;
    }
    bytes += size;
    from = index;
  }
  const kept = after.slice(from);
  if (!kept.some((line) => line.kind === "text")) {
    return { messages: [], truncated: true, oversized: true, empty: false };
  }
  const result = kept.map(toPublicMessage);
  if (lastBoundary >= 0) {
    const boundary = lines[lastBoundary]!;
    result.unshift({
      role: "bot",
      kind: "compaction",
      importedCompaction: true,
      at: boundary.at,
    });
  }
  return { messages: result, truncated, oversized: false, empty: false };
}
