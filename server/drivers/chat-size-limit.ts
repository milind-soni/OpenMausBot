import { createHash } from "node:crypto";
import { prefixBytes } from "../context-rebuild.ts";
import type { ChatContentPart } from "./chat-images.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { object } from "./openai-chat-protocol.ts";
import { RETRY_MAX_ATTEMPTS } from "./retry.ts";

/** nginx's "413 Request Entity Too Large" page, Express's "request entity too large", "Payload Too Large", and
 * OpenAI's "Request too large for <model>". */
const TOO_LARGE = /\b(?:request entity|payload|request) too large\b/i;
/** OpenAI's context_length_exceeded, and llama.cpp server's exceed_context_size_error (seen on b12532, streamed or not). */
const CONTEXT_REFUSALS: ReadonlySet<unknown> = new Set(["context_length_exceeded", "exceed_context_size_error"]);
/** Strata's chat-completions refusal is a plain 400 whose counts live in the message text
 * ("request exceeds the context window: prompt (N tokens) leaves no room to answer in the context (M); …"). */
const STRATA_CONTEXT_WINDOW = /request exceeds the context window/i;
/** vLLM, OpenRouter and DeepSeek name the window only in the message of a generic 400. vLLM's "maximum context length is N
 * tokens and your request has …" is about the max_tokens the person set instead. */
const WINDOW_EXCEEDED = /\bmaximum context length is (\d+) tokens\. However, (?:you requested|your prompt contains)\b/i;
/** What the same sentence counted: the prompt, or the prompt with the room asked for the answer. "At least N" is no count. */
const WINDOW_ASKED = /\byour prompt contains (\d+)|\byou requested (?:about )?(\d+) tokens/i;
const STRATA_PROMPT_TOKENS = /prompt \((\d+) tokens\)/;
const STRATA_CONTEXT_TOKENS = /in the context \((\d+)\)/;

const WINDOW_FILLED_BY_RESEND = 0.8;

function bodyError(body: string): Record<string, unknown> | undefined {
  try {
    return object(object(JSON.parse(body))?.error);
  } catch {
    return undefined;
  }
}

const bodyMessage = (body: string): string => {
  const message = bodyError(body)?.message;
  return typeof message === "string" ? message : "";
};

export function refusesRequestSize(status: number, body: string): boolean {
  if (status === 413 || TOO_LARGE.test(body)) return true;
  if (status !== 400) return false;
  const error = bodyError(body);
  if (error?.code === "context_length_exceeded" || CONTEXT_REFUSALS.has(error?.type)) return true;
  if (WINDOW_EXCEEDED.test(bodyMessage(body))) return true;
  // Strata: same 400, but the type is the generic one and only the message names the window.
  return error?.type === "invalid_request_error" && STRATA_CONTEXT_WINDOW.test(bodyMessage(body));
}

/** The window a refused request was counted against: llama.cpp's n_ctx, its context per slot; the others' message text. */
export function refusedWindow(body: string): number | undefined {
  const field = bodyError(body)?.n_ctx;
  if (typeof field === "number" && Number.isSafeInteger(field) && field > 0) return field;
  const message = bodyMessage(body), text = STRATA_CONTEXT_TOKENS.exec(message)?.[1] ?? WINDOW_EXCEEDED.exec(message)?.[1];
  const window = text === undefined ? undefined : Number(text);
  return typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : undefined;
}

/** The share of a refused request that fits the window its provider counted (llama.cpp's n_ctx of n_prompt_tokens;
 * the others' message counts). */
export function shareThatFits(body: string): number | undefined {
  const window = refusedWindow(body), field = bodyError(body)?.n_prompt_tokens;
  const asked = WINDOW_ASKED.exec(bodyMessage(body)), counted = STRATA_PROMPT_TOKENS.exec(bodyMessage(body))?.[1] ?? asked?.[1] ?? asked?.[2];
  const prompt = typeof field === "number" ? field : counted === undefined ? undefined : Number(counted);
  if (window === undefined || typeof prompt !== "number" || prompt < window) return undefined;
  return window / prompt * WINDOW_FILLED_BY_RESEND;
}

export class RequestTooLargeError extends Error {
  readonly bytes: number;
  readonly fits: number | undefined;
  readonly window: number | undefined;
  constructor(message: string, bytes: number, fits?: number, window?: number) {
    super(message);
    this.bytes = bytes;
    this.fits = fits;
    this.window = window;
  }
}

/** A provider that counts each refused request may be asked again with fresh counts, since bytes and its tokens differ
 * in proportion (an image, a dense prompt); a refusal that gives no count gets one smaller copy. */
export const resendsAllowed = (refusal: RequestTooLargeError): number => refusal.fits === undefined ? 1 : RETRY_MAX_ATTEMPTS - 1;

export const IMAGE_OMITTED = "[image omitted to fit the provider's size limit]";
export const TOOL_OUTPUT_SHORTENED = "\n[tool output shortened to fit the provider's size limit]";
export const TOOL_OUTPUT_OMITTED = "[earlier tool output omitted to fit the provider's size limit. The call already ran: do not repeat it to see this output; if you need what it did, check the current state first.]";
const omittedHistory = (count: number) =>
  `[${count} earlier message${count === 1 ? "" : "s"} omitted to fit the provider's size limit; full history remains in the app.]`;
const OMITTED_HISTORY = /^\[(\d+) earlier messages? omitted to fit the provider's size limit; full history remains in the app\.\]$/;
const omittedBefore = (message: OpenAIChatMessage): number | undefined => {
  const count = message.role === "assistant" && typeof message.content === "string" ? OMITTED_HISTORY.exec(message.content)?.[1] : undefined;
  return count === undefined ? undefined : Number(count);
};
/** A cut of an append-only text prompt; no omitted text or second copy of the wire history is retained. */
export interface TextHistoryTrim { key: string; messages: number; digest: string; dropped: number }

const textHistoryDigest = (messages: readonly OpenAIChatMessage[]) => createHash("sha256").update(JSON.stringify(messages)).digest("base64url");
const textHistory = (messages: readonly OpenAIChatMessage[]) => messages.every((message, index) =>
  (message.role === "user" || message.role === "assistant" || (index === 0 && message.role === "system")) && typeof message.content === "string" &&
  Object.keys(message).every((key) => key === "role" || key === "content") && omittedBefore(message) === undefined);
const textHistoryStart = (messages: readonly OpenAIChatMessage[]) => messages[0]?.role === "system" ? 1 : 0;

export function rememberTextHistoryTrim(before: readonly OpenAIChatMessage[], after: readonly OpenAIChatMessage[], key: string): TextHistoryTrim | undefined {
  if (!textHistory(before)) return undefined;
  const start = textHistoryStart(before), dropped = before.length - after.length + 1;
  const marker = after[start];
  if (dropped <= 0 || dropped >= before.length - start || (start && after[0] !== before[0]) || !marker || omittedBefore(marker) !== dropped ||
    !after.slice(start + 1).every((message, index) => message === before[start + dropped + index])) return undefined;
  return { key, messages: before.length, digest: textHistoryDigest(before), dropped };
}

export function reuseTextHistoryTrim(messages: readonly OpenAIChatMessage[], previous: TextHistoryTrim | undefined, key: string): OpenAIChatMessage[] | undefined {
  if (!previous || previous.key !== key || previous.messages >= messages.length || !textHistory(messages) ||
    textHistoryDigest(messages.slice(0, previous.messages)) !== previous.digest) return undefined;
  const start = textHistoryStart(messages);
  return [...messages.slice(0, start), { role: "assistant", content: omittedHistory(previous.dropped) }, ...messages.slice(start + previous.dropped)];
}

const LONG_TOOL_OUTPUT_BYTES = 4_000;
const SHORT_TOOL_OUTPUT_BYTES = 1_000;

export interface RequestSize {
  bytes: number;
  messages: number;
  images: number;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const isImage = (part: ChatContentPart) => part.type === "image_url";
const imagesIn = (message: OpenAIChatMessage) => Array.isArray(message.content) ? message.content.filter(isImage).length : 0;

export function requestSize(messages: readonly OpenAIChatMessage[], overheadBytes = 0): RequestSize {
  return {
    bytes: bytesOf(messages) + overheadBytes,
    messages: messages.length,
    images: messages.reduce((total, message) => total + imagesIn(message), 0),
  };
}

function withoutImages(message: OpenAIChatMessage): OpenAIChatMessage {
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map((part) => isImage(part) ? { type: "text" as const, text: IMAGE_OMITTED } : part) };
}

function withToolOutput(message: OpenAIChatMessage, change: (text: string) => string): OpenAIChatMessage {
  const content = typeof message.content === "string" ? message.content : "";
  let envelope: Record<string, unknown> | undefined;
  try { envelope = object(JSON.parse(content)); } catch { envelope = undefined; }
  return { ...message, content: typeof envelope?.result === "string" ? JSON.stringify({ ...envelope, result: change(envelope.result) }) : change(content) };
}

const shortenedToolOutput = (message: OpenAIChatMessage) =>
  withToolOutput(message, (text) => prefixBytes(text, SHORT_TOOL_OUTPUT_BYTES) + TOOL_OUTPUT_SHORTENED);
const omittedToolOutput = (message: OpenAIChatMessage) => withToolOutput(message, () => TOOL_OUTPUT_OMITTED);

/** Aims at `fits` of `refusedBytes`, half when the provider did not say: earlier history goes before this turn's own
 * older tool output, and the newest round is kept whole. `newestLast` shortens the newest round's output, which the
 * model has not read yet, only once nothing else is left. Null when nothing else could shrink. */
export function smallerResend(
  messages: readonly OpenAIChatMessage[],
  request: OpenAIChatMessage,
  refusedBytes: number,
  fits = 0.5,
  { newestLast = false }: { newestLast?: boolean } = {},
): { messages: OpenAIChatMessage[]; before: RequestSize; after: RequestSize } | null {
  const requestAt = messages.indexOf(request);
  if (requestAt < 0) throw new Error("the turn's request is not among the messages to resend");
  const before = requestSize(messages);
  const overhead = Math.max(0, refusedBytes - before.bytes);
  const target = Math.floor(refusedBytes * fits) - overhead;
  const out: Array<OpenAIChatMessage | null> = [...messages];
  const sizes = out.map(bytesOf);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  const replace = (index: number, next: OpenAIChatMessage | null) => {
    const size = next ? bytesOf(next) : 0;
    total += size - sizes[index]!;
    sizes[index] = size;
    out[index] = next;
  };
  // A tool result goes with the call it answers: OpenAI and Groq refuse a request that has one without the other.
  const dropWithResults = (index: number) => {
    replace(index, null);
    for (let next = index + 1; next < requestAt && messages[next]!.role === "tool"; next++) replace(next, null);
  };
  const shrinkable = messages.flatMap((message, index) => index === requestAt || message.role === "system" ? [] : [index]);
  const latestCalls = messages.findLastIndex((message) => message.role === "assistant" && Boolean(message.tool_calls?.length));
  const longOutputs = shrinkable.filter((index) => index > requestAt && messages[index]!.role === "tool" && sizes[index]! > LONG_TOOL_OUTPUT_BYTES);
  const unread = newestLast ? longOutputs.filter((index) => index > latestCalls) : [];
  const shorten = (index: number) => () => replace(index, shortenedToolOutput(out[index]!));
  const steps = [
    ...shrinkable.filter((index) => imagesIn(messages[index]!)).map((index) => () => replace(index, withoutImages(out[index]!))),
    ...longOutputs.filter((index) => !unread.includes(index)).map(shorten),
    ...shrinkable.filter((index) => index < requestAt && messages[index]!.role !== "tool" && omittedBefore(messages[index]!) === undefined)
      .map((index) => () => dropWithResults(index)),
    ...shrinkable.filter((index) => index > requestAt && index < latestCalls && messages[index]!.role === "tool"
      && sizes[index]! > bytesOf(omittedToolOutput(messages[index]!))).map((index) => () => replace(index, omittedToolOutput(out[index]!))),
    ...unread.map(shorten),
  ];
  let taken = 0;
  for (; taken < steps.length && total > target; taken++) steps[taken]!();
  if (!taken) return null;
  const earlier = messages.slice(0, requestAt);
  const notes = earlier.flatMap((message, index) => omittedBefore(message) === undefined ? [] : [index]);
  if (notes.length && earlier.some((_, index) => out[index] === null)) for (const index of notes) replace(index, null);
  const dropped = earlier.reduce((count, message, index) => out[index] === null ? count + (omittedBefore(message) ?? 1) : count, 0);
  const firstDropped = out.indexOf(null);
  const kept = out.flatMap((message, index) => [
    ...(dropped && index === firstDropped ? [{ role: "assistant" as const, content: omittedHistory(dropped) }] : []),
    ...(message ? [message] : []),
  ]);
  return { messages: kept, before: { ...before, bytes: refusedBytes }, after: requestSize(kept, overhead) };
}

export function sizeChange(before: RequestSize, after: RequestSize): string {
  return `${before.bytes} → ${after.bytes} bytes, ${before.messages} → ${after.messages} messages, ${before.images} → ${after.images} images`;
}
