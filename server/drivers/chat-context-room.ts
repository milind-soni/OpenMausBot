import { createHash } from "node:crypto";
// Room in a local model's context window: a prompt that leaves space for the reply, and what to do when a reply ran out.
import type { ChatToolDefinition } from "./chat-mcp-tools.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { rememberTextHistoryTrim, requestSize, reuseTextHistoryTrim, smallerResend, type TextHistoryTrim } from "./chat-size-limit.ts";

/** What an image part costs at most a vision model's resolution: never its base64 bytes. */
const IMAGE_TOKENS = 2_048;
/** The role markers and separators a chat template wraps each message in. */
const MESSAGE_TOKENS = 8;
/** Trimmed this far below the budget, the next rounds of the turn add to a stable prefix instead of trimming again. */
const KEPT_AFTER_TRIM = 0.7;
const KEPT_AFTER_CUT_OFF = 0.5;
const MAX_TRIMS = 6;

/** Counted the way the densest common tokenizers split text: Qwen's gives every digit its own token, and CSV, figures and
 * OCR text are mostly digits and punctuation, so a quarter of the characters (an English-prose rule) undercounts them
 * several times. Latin words count one token per four letters, other scripts one per character. */
export function textTokens(text: string): number {
  let tokens = 0;
  for (const [piece, latin, letters, space] of text.matchAll(/([A-Za-z]+)|(\p{L}+)|(\s+)|./gsu)) {
    if (latin) tokens += Math.ceil(latin.length / 4);
    else if (letters) tokens += letters.length;
    else if (space) tokens += space === " " ? 0 : 1;
    else if (piece) tokens += 1;
  }
  return tokens;
}

function messageTokens(message: OpenAIChatMessage): number {
  let tokens = MESSAGE_TOKENS;
  if (typeof message.content === "string") tokens += textTokens(message.content);
  else for (const part of message.content ?? []) tokens += part.type === "image_url" ? IMAGE_TOKENS : textTokens(JSON.stringify(part));
  for (const call of message.tool_calls ?? []) tokens += MESSAGE_TOKENS + textTokens(call.function.name) + textTokens(call.function.arguments);
  for (const reasoning of [message.reasoning_content, message.reasoning]) if (reasoning) tokens += textTokens(reasoning);
  if (message.reasoning_details?.length) tokens += textTokens(JSON.stringify(message.reasoning_details));
  return tokens;
}

export const estimateTokens = (messages: readonly OpenAIChatMessage[]): number =>
  messages.reduce((total, message) => total + messageTokens(message), 0);

/** Kept free for the reply and its tool-call arguments: the larger of 8k tokens and 15% of the window, at most a quarter
 * of a small window and 32k of a large one. */
export function replyRoom(window: number): number {
  return Math.round(Math.min(Math.max(8_192, window * 0.15), window / 4, 32_768));
}

export const CUT_OFF_NOTE = "[OpenMausBot: your last reply was cut off before it finished: the model ran out of room for it. Earlier tool output was shortened to make room. If you were writing your answer, continue exactly where it stopped. If you were calling a tool, nothing ran: call it again, and write any large content in smaller parts, several tool calls that each write one part.]";

export function cutOffMessage(window: number | undefined, usage: { input: number; output: number } | null): string {
  const output = window && usage && usage.input + usage.output < window * 0.9;
  return output
    ? "The model's reply reached its output limit before it finished, even after it was asked to write in smaller parts. The steps before it already ran and their results are kept: send a message to carry on from there."
    : `The model's context window${window ? ` (${window.toLocaleString("en-US")} tokens)` : ""} was full, so its reply was cut off before it finished, even after earlier tool output was shortened and it was asked to write in smaller parts. The steps before it already ran and their results are kept: send a message to carry on from there, or start a new chat for a fresh context.`;
}

/** llama.cpp (b12110) cancels every request in flight with "Context size has been exceeded." when the requests running
 * at once fill the KV cache its slots share, though each fits its own window; "failed to find a memory slot" is the
 * same failure from its decoder. */
const SERVER_OUT_OF_ROOM = /\bcontext size has been exceeded\b|\bfailed to find (?:a )?(?:free )?(?:memory|kv) slot\b|\bno (?:free |idle )?slots? (?:is )?available\b/i;

export const serverOutOfRoom = (failure: { message: string }): boolean => SERVER_OUT_OF_ROOM.test(failure.message);

interface Measured { sent: readonly OpenAIChatMessage[]; tools: string; tokens: number }

/** One turn's view of its prompt against the model's window. Its token count starts from what the server reported for
 * the turn's previous request whenever this one only adds to it, so only the new messages are estimated. */
export function createContextRoom(window: () => number | undefined, request: OpenAIChatMessage) {
  let measured: Measured | undefined;
  let density = 1;
  const addsTo = (last: Measured, messages: readonly OpenAIChatMessage[], tools: string) =>
    last.tools === tools && messages.length >= last.sent.length && last.sent.every((message, index) => messages[index] === message);
  const estimate = (messages: readonly OpenAIChatMessage[], tools: readonly ChatToolDefinition[]): number => {
    const listed = JSON.stringify(tools);
    if (measured && addsTo(measured, messages, listed)) return measured.tokens + estimateTokens(messages.slice(measured.sent.length));
    return Math.ceil((estimateTokens(messages) + textTokens(listed)) * density);
  };
  const budget = (size: number) => size - replyRoom(size);
  /** Drops what `smallerResend` drops first until the estimate reaches `goal`; the estimates before and after, or null. */
  const shrinkTo = (messages: OpenAIChatMessage[], tools: readonly ChatToolDefinition[], goal: number) => {
    const before = estimate(messages, tools);
    let now = before;
    for (let round = 0; round < MAX_TRIMS && now > goal; round++) {
      const fixed = textTokens(JSON.stringify(tools));
      const fits = Math.max(0.05, (goal - fixed) / Math.max(1, now - fixed));
      const smaller = smallerResend(messages, request, requestSize(messages).bytes, fits, { newestLast: true });
      if (!smaller) break;
      messages.splice(0, messages.length, ...smaller.messages);
      now = estimate(messages, tools);
    }
    return now < before ? { before, after: now } : null;
  };
  return {
    /** Records the server's count of the prompt just sent. */
    measured(messages: readonly OpenAIChatMessage[], tools: readonly ChatToolDefinition[], promptTokens: number) {
      if (!(promptTokens > 0)) return;
      const listed = JSON.stringify(tools);
      const guessed = estimateTokens(messages) + textTokens(listed);
      if (guessed > 0) density = Math.max(1, promptTokens / guessed);
      measured = { sent: [...messages], tools: listed, tokens: promptTokens };
    },
    /** Shrinks the prompt in place when it leaves the reply less than its room. */
    fit(messages: OpenAIChatMessage[], tools: readonly ChatToolDefinition[], previousCut?: OpenAIChatMessage[]) {
      const size = window();
      if (!size) return null;
      const before = estimate(messages, tools);
      if (before <= budget(size)) return null;
      if (previousCut) {
        const after = estimate(previousCut, tools);
        if (after <= budget(size)) {
          messages.splice(0, messages.length, ...previousCut);
          return { before, after };
        }
      }
      return shrinkTo(messages, tools, budget(size) * KEPT_AFTER_TRIM);
    },
    fitsWindow: (messages: readonly OpenAIChatMessage[], tools: readonly ChatToolDefinition[]) => {
      const size = window();
      return !size || estimate(messages, tools) <= size;
    },
    /** After a reply the window cut off: half the prompt budget, or half the prompt when the window is not known. */
    afterCutOff(messages: OpenAIChatMessage[], tools: readonly ChatToolDefinition[]) {
      const size = window();
      return shrinkTo(messages, tools, size ? budget(size) * KEPT_AFTER_CUT_OFF : estimate(messages, tools) * KEPT_AFTER_CUT_OFF);
    },
  };
}

/** Remembers only the cut made before a successful single-round text reply, never after a refusal or tool round. */
export function createTextTrimTracker(ephemeral: boolean) {
  let first = true;
  let source: { before: OpenAIChatMessage[]; key: string } | undefined;
  return {
    previous: undefined as TextHistoryTrim | undefined,
    fit(room: ReturnType<typeof createContextRoom> | undefined, messages: OpenAIChatMessage[], request: OpenAIChatMessage | undefined,
      tools: ChatToolDefinition[], identity: readonly unknown[]) {
      const eligible = first && room && !ephemeral && messages.at(-1) === request;
      first = false;
      const trimKey = () => createHash("sha256").update(JSON.stringify([identity, tools])).digest("base64url");
      const key = eligible && this.previous ? trimKey() : undefined;
      const before = eligible ? [...messages] : undefined;
      const previous = key ? reuseTextHistoryTrim(messages, this.previous, key) : undefined;
      const trimmed = room?.fit(messages, tools, previous);
      source = trimmed && before ? { before, key: key ?? trimKey() } : undefined;
      return trimmed;
    },
    remember(messages: readonly OpenAIChatMessage[], tail: OpenAIChatMessage[], replies: string[]) {
      return source && tail.length === 1 && tail[0]?.role === "assistant" && replies.length === 1
        ? rememberTextHistoryTrim([...source.before, ...tail], messages, source.key) : undefined;
    },
  };
}
