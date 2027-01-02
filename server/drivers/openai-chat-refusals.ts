// How a chat-completions provider says no to a request, and what that means for the turn.
import { isClientCancellation } from "../../shared/client-cancel.ts";
import { serverOutOfRoom } from "./chat-context-room.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { TEXT_ONLY_ATTACHMENT_NOTE, TEXT_ONLY_SCREENSHOT_NOTE } from "./openai-chat-prompts.ts";
import { ChatProtocolError, object } from "./openai-chat-protocol.ts";
import { classifyError, computeBackoff } from "./retry.ts";
import { sseFrameData } from "./sse-frames.ts";

export interface ProviderBody {
  error?: unknown;
  base_resp?: { status_code?: unknown; status_msg?: unknown };
}

/** MiniMax reports auth, balance and parameter failures as `base_resp` with HTTP 200. */
function providerError(json: ProviderBody): string | null {
  if (typeof json.error === "string") return json.error;
  const error = object(json.error);
  if (error) return typeof error.message === "string" ? error.message : "unknown error";
  const code = json.base_resp?.status_code;
  if (typeof code === "number" && code !== 0) {
    const msg = typeof json.base_resp?.status_msg === "string" ? json.base_resp.status_msg : "";
    return `upstream error ${code}${msg ? `: ${msg}` : ""}`;
  }
  return null;
}

const MACHINE_CODE = /^[a-z][a-z0-9_]*$/;

/** A failed response's own error message, then its machine code (trial-credit.ts parses it), else the raw body. */
export function httpErrorDetail(body: string, limit = 500): string {
  let json: ProviderBody | undefined;
  try { json = object(JSON.parse(body)); } catch { json = undefined; }
  const message = json ? providerError(json) : null;
  if (!message || message === "unknown error") return body.slice(0, limit);
  const code = object(json?.error)?.code;
  const suffix = typeof code === "string" && MACHINE_CODE.test(code) ? ` (${code})` : "";
  return message.slice(0, limit) + suffix;
}

export class UnsupportedChatToolsError extends Error {}

const imageRefusals = new WeakSet<Error>();

function classifyImageError(error: Error, detail: unknown): void {
  const fields = object(detail);
  const code = fields?.code;
  if (code != null && ![400, 422, 500, "400", "422", "500", "invalid_request_error", "unsupported_image_input"].includes(code as string | number)) return;
  if (fields?.type != null && !["BadRequestError", "invalid_request_error", "invalid_request", "bad_request_error"].includes(String(fields.type))) return;
  const message = fields?.message ?? detail;
  if (typeof message === "string" && IMAGE_REFUSALS.some(pattern => pattern.test(message))) imageRefusals.add(error);
}

export class ChatHttpError extends Error {
  readonly status: number;
  /** The capped wait the provider asked for before another try. */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, message: string, body?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    if (body && IMAGE_REFUSAL_STATUSES.has(status)) {
      try {
        const value = JSON.parse(body);
        classifyImageError(this, value?.error ?? value);
      } catch {
        if (!/^\s*[[{]/.test(body)) classifyImageError(this, body);
      }
    }
  }
}

/** The provider's own wait when its refusal named one, else the usual backoff. */
export const chatRetryDelay = (error: unknown, attempt: number): number =>
  (error instanceof ChatHttpError ? error.retryAfterMs : undefined) ?? computeBackoff(attempt);

export class ChatCompletionError extends ChatProtocolError {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The provider closed the stream with neither finish_reason nor [DONE]; resending repeats nothing. */
export class StreamTruncatedError extends ChatProtocolError {}

export function rejectsToolsParameter(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  let envelope: Record<string, unknown> | undefined;
  try { envelope = object(JSON.parse(body)); } catch { return false; }
  const error = object(envelope?.error);
  if (error?.param === "tools" && error.code === "unsupported_parameter") return true;
  const message = error?.message ?? envelope?.error;
  return typeof message === "string" && (
    /\bdoes not support (?:tools|tool calling|function calling)(?:[.!]?$|[.!]?\s)/i.test(message) ||
    /\b(?:tools|tool calling|function calling) (?:is|are) not supported\b/i.test(message) ||
    /^(?:unsupported|unknown|unrecognized) (?:parameter|field):?\s*['"]?tools['"]?[.!]?$/i.test(message.trim())
  );
}

export class UnsupportedReasoningReplayError extends Error {}

/** DeepSeek-style providers need `reasoning_content` echoed on a tool-call message; Groq rejects it. */
export function rejectsReasoningReplay(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  let envelope: Record<string, unknown> | undefined;
  try { envelope = object(JSON.parse(body)); } catch { return false; }
  const message = object(envelope?.error)?.message ?? envelope?.error;
  return typeof message === "string" && /\breasoning_content\b/.test(message) &&
    /\b(?:unsupported|not supported|unknown|unrecognized|unexpected|not permitted|not allowed)\b/i.test(message);
}

/** A text-only model's refusal of a request that carries an image, by server: NVIDIA Dynamo (which can say it inside an
 * HTTP 200 stream), vLLM, SGLang and llama.cpp (the same first words), and Z.ai. */
const IMAGE_REFUSALS = [
  /\bmultimodal processing is not enabled\b/i,
  /\bis not a multimodal model\b/i,
  /\bimage input is not supported\b/i,
  /\bmessages\.content\.type is invalid, allowed values: \[['"]text['"]\]/i,
];

/** llama.cpp answers 500, the others 400 or 422. A refusal inside a stream may carry no status. */
const IMAGE_REFUSAL_STATUSES = new Set([400, 422, 500]);

/** Puts the notes a known text-only model gets in place of a refused request's images, so it may go again: the refusal ran
 * nothing. `record` keeps what the person's message was sent as. False, with nothing changed, when the error is no such
 * refusal or the request carries no image. */
export function dropRefusedImages(error: Error, messages: readonly OpenAIChatMessage[], request: OpenAIChatMessage | undefined, record: { sent: string } | undefined): boolean {
  if (!(error instanceof ChatHttpError || error instanceof ChatProtocolError)) return false;
  if ("status" in error && !IMAGE_REFUSAL_STATUSES.has(error.status as number)) return false;
  if (!imageRefusals.has(error)) return false;
  let dropped = false;
  for (const message of messages) {
    if (!Array.isArray(message.content) || !message.content.some((part) => part.type === "image_url")) continue;
    dropped = true;
    if (message === request) {
      message.content = [...message.content.flatMap((part) => part.type === "text" ? [part.text] : []), TEXT_ONLY_ATTACHMENT_NOTE].join("\n\n");
      if (record) record.sent = message.content;
    } else message.content = message.content.map((part) => part.type === "text" ? part.text : TEXT_ONLY_SCREENSHOT_NOTE).join("\n");
  }
  return dropped;
}

/** Groq fails a completion with `tool_use_failed` when a generated tool call is invalid: usually a
 *  tool it was not offered (gpt-oss inventing a "json" tool), sometimes arguments missing the schema.
 *  oMLX ends the stream with `invalid_tool_call` or `incomplete_tool_call` when it cannot parse the
 *  model's tool call. */
export class RejectedToolCallError extends ChatProtocolError {
  readonly refusal: Record<string, unknown>;
  constructor(message: string, refusal: Record<string, unknown>) {
    super(message);
    this.refusal = refusal;
  }
}

const TOOL_CALL_FAILURES = new Set(["tool_use_failed", "invalid_tool_call", "incomplete_tool_call"]);

export const toolCallRefusal = (error: unknown) => {
  const body = object(error);
  return typeof body?.code === "string" && TOOL_CALL_FAILURES.has(body.code) ? body : undefined;
};

export function refusedToolCall(status: number, body: string) {
  if (status !== 400) return undefined;
  try { return toolCallRefusal(object(JSON.parse(body))?.error); } catch { return undefined; }
}

export function refusedToolCallFailure(error: RejectedToolCallError, earlierSteps: boolean): string {
  const words = typeof error.refusal.message === "string" ? error.refusal.message : error.message;
  const tool = /attempted to call tool '([^']+)'/.exec(words)?.[1];
  const what = tool ? `tried to use a tool it was not given ("${tool}")` : "made a tool call the provider rejected";
  const next = earlierSteps
    ? "The steps before it already ran, so ask only for what's left."
    : "Nothing ran. Retry; if it keeps happening, rephrase the request or choose another model.";
  return `The model ${what}. ${next} Provider: ${words.slice(0, 200)}`;
}

/** MiniMax's codes for a request or token limit per minute (https://platform.minimax.io/docs/api-reference/errorcode). */
const MINIMAX_BUSY: ReadonlySet<unknown> = new Set([1002, 1039]);

export function completionError(json: ProviderBody, label: string): ChatProtocolError | ChatHttpError | null {
  const message = providerError(json);
  if (!message) return null;
  const text = `provider returned a ${label}: ${message.slice(0, 200)}`;
  if (classifyError({ text: message }).reason === "provider_safety") {
    return new ChatProtocolError(`Request blocked by the provider's safety systems. ${text}`);
  }
  const refusal = toolCallRefusal(json.error);
  if (refusal) return new RejectedToolCallError(text, refusal);
  const code = object(json.error)?.code;
  const status = code === "rate_limit_exceeded" || MINIMAX_BUSY.has(json.base_resp?.status_code) ? 429 : code;
  const passing = typeof status === "number" && (status === 429 || (status >= 500 && status < 600))
    && !isClientCancellation(message) && !serverOutOfRoom({ message }) && classifyError({ text: `HTTP ${status}: ${message}` }).transient;
  const error = passing ? new ChatHttpError(status, `HTTP ${status}: ${text}`)
    : typeof status === "number" ? new ChatCompletionError(status, text) : new ChatProtocolError(text);
  classifyImageError(error, json.error);
  return error;
}

/** The joined data of an SSE event, or undefined when it has no data. llama.cpp before b7200 (seen on b6500) refuses a
 * streamed request with HTTP 200 and an `error:` event holding the bare error: that throws what `failure` makes of it. */
export function sseData(line: string, failure: (status: number, body: string) => Error): string | undefined {
  const errorLine = line.split("\n").find(field => field.startsWith("error:"));
  if (errorLine) {
    const event = errorLine.slice("error:".length).trim();
    let error: Record<string, unknown> | undefined;
    try { error = object(JSON.parse(event)); } catch { error = undefined; }
    if (typeof error?.code === "number") throw failure(error.code, JSON.stringify({ error }));
    const problem = new ChatProtocolError(`provider returned a streaming error: ${event.slice(0, 200)}`);
    classifyImageError(problem, error ?? event);
    throw problem;
  }
  return sseFrameData(line);
}
