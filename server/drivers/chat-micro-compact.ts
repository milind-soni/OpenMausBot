// Cache-preserving micro-compaction of stale tool outputs for the Chat Completions runtime.
// - Across turns (openai-chat-replay.ts): keeps the newest HOT_REPLAY_TURNS completed turns verbatim so back-to-back
//   turns retain a 100% prompt-cache hit; once a completed turn ages past that window, large role:"tool" outputs are
//   compacted once and persisted on the turn record so all subsequent turns replay the exact same compacted prefix.
// - Within a long multi-round turn (openai-chat.ts): once a turn exceeds IN_TURN_KEEP_RECENT_ROUNDS tool rounds and
//   accumulates more than IN_TURN_MIN_STALE_TOOL_BYTES of stale tool output, compacts large outputs from older rounds
//   while leaving the user request and the newest rounds untouched.
import { prefixBytes } from "../context-rebuild.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { object } from "./openai-chat-protocol.ts";

/** Recent completed turns kept verbatim so consecutive turns keep a full prompt-cache hit. */
export const HOT_REPLAY_TURNS = 2;
/** Minimum tool output byte size before an aged-out completed turn's tool output is compacted. */
export const MICRO_COMPACT_THRESHOLD_BYTES = 2_048;
/** UTF-8-safe head preview kept when compacting a stale tool output. */
export const MICRO_COMPACT_PREVIEW_BYTES = 400;
/** Tool rounds kept verbatim at the tail of an active multi-round turn before compacting older rounds. */
export const IN_TURN_KEEP_RECENT_ROUNDS = 4;
/** Minimum stale tool output bytes in an active turn before triggering in-turn micro-compaction. */
export const IN_TURN_MIN_STALE_TOOL_BYTES = 32_768;
/** Per-tool-output size threshold for in-turn micro-compaction of older rounds. */
export const IN_TURN_TOOL_THRESHOLD_BYTES = 4_096;

const COMPACTED_MARKER = "[earlier tool output compacted:";

function compactNote(omittedBytes: number): string {
  return `\n${COMPACTED_MARKER} ${omittedBytes.toLocaleString("en-US")} bytes omitted; the assistant already processed this result — do not re-run unless current state is needed]`;
}

function compactText(text: string, thresholdBytes: number, previewBytes: number): { text: string; saved: number } | null {
  if (text.includes(COMPACTED_MARKER)) return null;
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= thresholdBytes) return null;
  const head = prefixBytes(text, previewBytes);
  const headBytes = Buffer.byteLength(head, "utf8");
  const omitted = Math.max(0, totalBytes - headBytes);
  const next = head + compactNote(omitted);
  const nextBytes = Buffer.byteLength(next, "utf8");
  if (nextBytes >= totalBytes) return null;
  return { text: next, saved: totalBytes - nextBytes };
}

/** Compacts one role:"tool" message if its payload exceeds `thresholdBytes`, preserving JSON `{ result }` envelopes. */
export function microCompactToolMessage(
  message: OpenAIChatMessage,
  thresholdBytes = MICRO_COMPACT_THRESHOLD_BYTES,
  previewBytes = MICRO_COMPACT_PREVIEW_BYTES,
): { message: OpenAIChatMessage; saved: number } {
  if (message.role !== "tool" || typeof message.content !== "string") return { message, saved: 0 };
  let envelope: Record<string, unknown> | undefined;
  try { envelope = object(JSON.parse(message.content)); } catch { envelope = undefined; }
  if (envelope && typeof envelope.result === "string") {
    const compacted = compactText(envelope.result, thresholdBytes, previewBytes);
    if (!compacted) return { message, saved: 0 };
    return { message: { ...message, content: JSON.stringify({ ...envelope, result: compacted.text }) }, saved: compacted.saved };
  }
  const compacted = compactText(message.content, thresholdBytes, previewBytes);
  if (!compacted) return { message, saved: 0 };
  return { message: { ...message, content: compacted.text }, saved: compacted.saved };
}

/** Compacts all large role:"tool" messages in a completed turn's message list; returns changed=false when nothing shrank. */
export function microCompactTurnMessages(
  messages: readonly OpenAIChatMessage[],
  thresholdBytes = MICRO_COMPACT_THRESHOLD_BYTES,
): { messages: OpenAIChatMessage[]; changed: boolean; bytesSaved: number } {
  let changed = false;
  let bytesSaved = 0;
  const next = messages.map((message) => {
    const result = microCompactToolMessage(message, thresholdBytes);
    if (result.saved > 0) {
      changed = true;
      bytesSaved += result.saved;
      return result.message;
    }
    return message;
  });
  return { messages: changed ? next : [...messages], changed, bytesSaved };
}

/** Compacts large stale tool outputs from earlier rounds of an active multi-round turn in place, preserving `request`
 * and the newest `keepRecentRounds` tool rounds untouched. Returns null when thresholds are not reached. */
export function microCompactInTurn(
  messages: OpenAIChatMessage[],
  request: OpenAIChatMessage,
  options: { keepRecentRounds?: number; minTotalToolBytes?: number; thresholdBytes?: number } = {},
): { compacted: number; bytesSaved: number } | null {
  const requestAt = messages.indexOf(request);
  if (requestAt < 0) return null;
  const keepRecentRounds = options.keepRecentRounds ?? IN_TURN_KEEP_RECENT_ROUNDS;
  const minTotalToolBytes = options.minTotalToolBytes ?? IN_TURN_MIN_STALE_TOOL_BYTES;
  const thresholdBytes = options.thresholdBytes ?? IN_TURN_TOOL_THRESHOLD_BYTES;

  // Identify each assistant tool-call round after `request`.
  const roundStarts: number[] = [];
  for (let i = requestAt + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) roundStarts.push(i);
  }
  if (roundStarts.length <= keepRecentRounds) return null;

  const cutoff = roundStarts[roundStarts.length - keepRecentRounds]!;
  let staleBytes = 0;
  for (let i = requestAt + 1; i < cutoff; i++) {
    const msg = messages[i]!;
    if (msg.role === "tool" && typeof msg.content === "string" && !msg.content.includes(COMPACTED_MARKER)) {
      staleBytes += Buffer.byteLength(msg.content, "utf8");
    }
  }
  if (staleBytes < minTotalToolBytes) return null;

  let compacted = 0;
  let bytesSaved = 0;
  for (let i = requestAt + 1; i < cutoff; i++) {
    const result = microCompactToolMessage(messages[i]!, thresholdBytes);
    if (result.saved > 0) {
      messages[i] = result.message;
      compacted += 1;
      bytesSaved += result.saved;
    }
  }
  return compacted > 0 ? { compacted, bytesSaved } : null;
}
