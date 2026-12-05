// OpenAI's Responses API, for the models that refuse function tools over Chat Completions. The turn keeps its
// Chat-shaped messages; this file translates them on the way out and reads the event stream on the way in.
// https://developers.openai.com/api/docs/guides/migrate-to-responses
import type { Completion, OpenAIChatMessage } from "./openai-chat.ts";
import type { ChatContentPart } from "./chat-images.ts";
import type { ChatToolDefinition } from "./chat-mcp-tools.ts";
import { createHash } from "node:crypto";
import { ChatProtocolError, ChatToolCalls, object } from "./openai-chat-protocol.ts";

export type ResponseItem = Record<string, unknown>;

/** `chat-reasoning-off` is Chat Completions with `reasoning_effort: "none"`, which the refusal itself offers. */
export type ModelRoute = "chat" | "responses" | "chat-reasoning-off";
export type RouteRefusal = "tools-need-responses" | "responses-unavailable" | "summaries-refused";

export function selectedReasoningEffort(body: Record<string, unknown>, route: ModelRoute, variant?: string, selectedWithoutEffort = false): unknown {
  const effort = body.reasoning_effort ?? object(body.reasoning)?.effort;
  if (route === "chat-reasoning-off" && variant && (effort === undefined ? selectedWithoutEffort : effort !== "none")) {
    throw new ChatProtocolError("This endpoint requires disabling reasoning to use tools. Your selected effort was not changed; use the provider default or choose another endpoint.");
  }
  return effort;
}

export class ModelRouteRefused extends Error {
  readonly refusal: RouteRefusal;
  constructor(refusal: RouteRefusal, message: string) {
    super(message);
    this.refusal = refusal;
  }
}

export function noRouteLeft(provider: string): string {
  return `This model can only use tools through OpenAI's Responses API, and this API address or key can't reach it. Choose another model. Provider: ${provider.slice(0, 300)}`;
}

export function isOpenAIAddress(apiUrl: string): boolean {
  let url: URL;
  try { url = new URL(apiUrl); } catch { return false; }
  const own = url.hostname === "api.openai.com" || url.hostname.endsWith(".api.openai.com");
  return own && url.protocol === "https:" && url.pathname.replace(/\/+$/, "") === "/v1";
}

/** Each model only moves forward (chat, responses, chat-reasoning-off), so a resend can never loop. A call without tools
 * never meets the refusal and stays on Chat Completions. */
export function createModelRoutes(apiUrl: string, responsesOnly = false) {
  const servesResponses = isOpenAIAddress(apiUrl);
  const routes = new Map<string, ModelRoute>();
  const noSummaries = new Set<string>();
  return {
    routeFor: (model: string, hasTools: boolean): ModelRoute => responsesOnly ? "responses" : hasTools ? routes.get(model) ?? "chat" : "chat",
    summaries: (model: string) => !noSummaries.has(model),
    /** False when the model has nothing left to try. */
    advance(model: string, refusal: RouteRefusal): boolean {
      if (responsesOnly && refusal !== "summaries-refused") return false;
      const route = routes.get(model) ?? "chat";
      if (refusal === "summaries-refused") {
        if (noSummaries.has(model)) return false;
        noSummaries.add(model);
        return true;
      }
      if (refusal === "tools-need-responses" && route === "chat") {
        routes.set(model, servesResponses ? "responses" : "chat-reasoning-off");
        return true;
      }
      if (refusal === "responses-unavailable" && route === "responses") {
        routes.set(model, "chat-reasoning-off");
        return true;
      }
      return false;
    },
  };
}

function errorIn(body: string): Record<string, unknown> | undefined {
  try { return object(object(JSON.parse(body))?.error); } catch { return undefined; }
}

/** The answer that moves a model to another route, read from what the provider said rather than from a list of models. */
export function routeRefusal(route: ModelRoute, status: number, body: string): RouteRefusal | null {
  if (route !== "responses") {
    // "Function tools with reasoning_effort are not supported for gpt-6.1-sol in /v1/chat/completions. To use function
    // tools, use /v1/responses or set reasoning_effort to 'none'." A relay may wrap it, so the whole body is read.
    if (status !== 400 && status !== 422) return null;
    if (/\bv1\/responses\b/i.test(body) && /\breasoning_effort\b/i.test(body)) return "tools-need-responses";
    return route === "chat-reasoning-off" && /\breasoning[._]effort\b|'none'/i.test(body) ? "tools-need-responses" : null;
  }
  const error = errorIn(body);
  const message = typeof error?.message === "string" ? error.message : "";
  // Summaries need a verified organization: https://developers.openai.com/api/docs/guides/reasoning
  if (status === 400 && (error?.param === "reasoning.summary" || /\breasoning summar/i.test(message))) return "summaries-refused";
  if (status === 404 || status === 405) return error?.code === "model_not_found" ? null : "responses-unavailable";
  // A restricted key may hold Chat Completions but not `api.responses.write`; the key itself is fine.
  if ((status === 401 || status === 403) && /\bmissing scopes?\b/i.test(message)) return "responses-unavailable";
  return null;
}

function inputContent(content: ChatContentPart[]) {
  return content.map((part) => part.type === "image_url"
    ? { type: "input_image", image_url: part.image_url.url, detail: "auto" }
    : { type: "input_text", text: part.text });
}

// OpenAI's Responses API owns the `tool_search` namespace and refuses a function of that name with HTTP 400 ("Function
// 'tool_search.tool_search' not allowed in reserved namespace 'tool_search'"), on api.openai.com and the ChatGPT plan
// route alike. Hermes (agent/transports/codex.py) sends such a tool under an alias and reads its calls back.
const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["tool_search"]);
const RESERVED_ALIAS_PREFIX = "omb_";
const MAX_CALL_ID_CHARS = 64;

export interface WireToolNames { toWire(name: string): string; fromWire(name: string): string }

/** Every tool goes out as a top-level function; a reserved name goes out as `omb_<name>`, or `omb_<name>_2` when a
 * listed tool already has that name. */
export function wireToolNames(tools: readonly ChatToolDefinition[]): WireToolNames {
  const taken = new Set(tools.map((tool) => tool.function.name));
  const toWire = new Map<string, string>(), fromWire = new Map<string, string>();
  for (const name of taken) {
    if (!RESERVED_TOOL_NAMES.has(name)) continue;
    let alias = `${RESERVED_ALIAS_PREFIX}${name}`;
    for (let suffix = 2; taken.has(alias); suffix += 1) alias = `${RESERVED_ALIAS_PREFIX}${name}_${suffix}`;
    taken.add(alias);
    toWire.set(name, alias);
    fromWire.set(alias, name);
  }
  return { toWire: (name) => toWire.get(name) ?? name, fromWire: (name) => fromWire.get(name) ?? name };
}

/** Responses caps `call_id` at 64 characters; a longer id from another engine's history (Codex's app-server namespaces
 * its MCP call ids past it) goes out as a surrogate that its call and its output share. */
function wireCallId(id: string | undefined): string | undefined {
  return id === undefined || id.length <= MAX_CALL_ID_CHARS ? id : `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

function inputItems(message: OpenAIChatMessage, replay: ResponseItem[] | undefined, names: WireToolNames): ResponseItem[] {
  if (message.role === "system") return [];
  // A stateless reasoning model needs every output item back untouched, its reasoning and assistant `phase` included:
  // https://developers.openai.com/api/docs/guides/reasoning#keeping-reasoning-items-in-context
  if (replay) return replay;
  if (message.role === "tool") {
    return [{ type: "function_call_output", call_id: wireCallId(message.tool_call_id), output: typeof message.content === "string" ? message.content : JSON.stringify(message.content) }];
  }
  const said = Array.isArray(message.content) ? inputContent(message.content) : message.content;
  return [
    ...(said ? [{ role: message.role, content: said }] : []),
    ...(message.tool_calls ?? []).map((call) => ({ type: "function_call", call_id: wireCallId(call.id), name: names.toWire(call.function.name), arguments: call.function.arguments })),
  ];
}

/** `store: false` keeps a turn on OpenAI's side no longer than Chat Completions would, and returns reasoning encrypted.
 * Omitting `strict` would let Responses rewrite each tool's schema into strict mode, where optional arguments become
 * required; Chat Completions is non-strict, and the tools validate against their own schemas. */
export function responsesRequest(input: {
  model: string;
  messages: readonly OpenAIChatMessage[];
  tools: readonly ChatToolDefinition[];
  replay: (message: OpenAIChatMessage) => ResponseItem[] | undefined;
  summaries: boolean;
  /** The reasoning level the person picked, as the Chat Completions body would carry it in `reasoning_effort`. */
  effort?: unknown;
}): Record<string, unknown> {
  const instructions = input.messages.filter((message) => message.role === "system" && typeof message.content === "string")
    .map((message) => message.content).join("\n\n");
  const names = wireToolNames(input.tools);
  return {
    model: input.model,
    stream: true,
    store: false,
    ...(instructions ? { instructions } : {}),
    input: input.messages.flatMap((message) => inputItems(message, input.replay(message), names)),
    ...(input.summaries || typeof input.effort === "string" ? { reasoning: {
      ...(typeof input.effort === "string" ? { effort: input.effort } : {}), ...(input.summaries ? { summary: "auto" } : {}),
    } } : {}),
    tools: input.tools.map(({ function: { name, description, parameters } }) => ({ type: "function", name: names.toWire(name), description, parameters, strict: false })),
  };
}

const FAILURE_STATUS: Record<string, number> = { rate_limit_exceeded: 429, server_error: 500, subscription_sharing_usage_limit_exceeded: 429, token_expired: 401, invalid_api_key: 401 };
/** `response.created` and `response.completed` echo the request's instructions and tools. */
const MAX_FRAME_CHARS = 16_000_000;

function partsText(parts: unknown, ...fields: string[]): string {
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => {
    const row = object(part);
    return fields.map((field) => row?.[field]).find((value) => typeof value === "string") ?? "";
  }).join("");
}

/** `response.failed` and `error` answer with HTTP 200 what Chat Completions answers with a status, so `fail` reads them
 * the same way. */
export async function readResponsesStream(body: ReadableStream<Uint8Array> | null, handlers: {
  reasoning: boolean;
  /** The request's tool names, so a call to an aliased tool comes back under the tool's own name. */
  names?: WireToolNames;
  onBytes(): void;
  onDelta(delta: string, kind: "assistant_text" | "reasoning_text"): void;
  fail(status: number, body: string): Error;
}): Promise<Completion> {
  if (!body) throw new ChatProtocolError("OpenAI returned no response body");
  let text = "";
  let reasoning = "";
  let lastTextItem: unknown;
  let lastSummaryPart: string | undefined;
  let finishReason: string | null = null;
  let usage: Completion["usage"] = null;
  const streamed = new Set<unknown>();
  const done = new Map<number, ResponseItem>();
  const finishedItems = new Set<string>();
  const calls = new ChatToolCalls();
  let callCount = 0;

  const say = (delta: string, item: unknown) => {
    if (!delta) return;
    const piece = (text && item !== lastTextItem ? "\n\n" : "") + delta;
    lastTextItem = item;
    text += piece;
    handlers.onDelta(piece, "assistant_text");
  };
  const think = (delta: string, part: string) => {
    if (!delta || !handlers.reasoning) return;
    const piece = (reasoning && part !== lastSummaryPart ? "\n\n" : "") + delta;
    lastSummaryPart = part;
    reasoning += piece;
    handlers.onDelta(piece, "reasoning_text");
  };
  const finishItem = (item: ResponseItem, position: number) => {
    done.set(position, item);
    if (typeof item.id === "string") finishedItems.add(item.id);
    if (item.type === "function_call") {
      const name = typeof item.name === "string" && handlers.names ? handlers.names.fromWire(item.name) : item.name;
      calls.add([{ index: callCount++, id: item.call_id, type: "function", function: { name, arguments: item.arguments } }], true);
    } else if (item.type === "message" && !streamed.has(item.id)) {
      say(partsText(item.content, "text", "refusal"), item.id);
    } else if (item.type === "reasoning" && !streamed.has(item.id)) {
      think(partsText(item.summary, "text"), `${String(item.id)}:0`);
    }
  };
  const finish = (response: Record<string, unknown> | undefined) => {
    if (Array.isArray(response?.output)) {
      // Items the stream never finished (a cut message) join from the final output; one without an id only when nothing
      // finished, so a call already finished under another position can never run twice.
      const none = !done.size;
      for (const [position, item] of response.output.entries()) {
        const known = object(item) ? (item as ResponseItem).id : undefined;
        if (object(item) && !done.has(position) && (typeof known === "string" ? !finishedItems.has(known) : none)) finishItem(item as ResponseItem, position);
      }
    }
    const used = object(response?.usage);
    const cachedInput = object(used?.input_tokens_details)?.cached_tokens;
    if (used) usage = { input: Number(used.input_tokens) || 0, output: Number(used.output_tokens) || 0,
      ...(typeof cachedInput === "number" && Number.isFinite(cachedInput) && cachedInput >= 0 ? { cachedInput } : {}) };
  };
  const failure = (error: Record<string, unknown> | undefined) => {
    const code = typeof error?.code === "string" ? error.code : "";
    return handlers.fail(FAILURE_STATUS[code] ?? 400, JSON.stringify({ error: error ?? { message: "unknown error" } }));
  };

  const consume = (event: Record<string, unknown>): boolean => {
    const delta = typeof event.delta === "string" ? event.delta : "";
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        streamed.add(event.item_id);
        say(delta, event.item_id);
        return false;
      case "response.reasoning_summary_text.delta":
        streamed.add(event.item_id);
        think(delta, `${String(event.item_id)}:${String(event.summary_index)}`);
        return false;
      case "response.output_item.done": {
        const item = object(event.item);
        if (item) finishItem(item, typeof event.output_index === "number" ? event.output_index : done.size);
        return false;
      }
      case "response.completed":
        finish(object(event.response));
        finishReason = callCount ? "tool_calls" : "stop";
        return true;
      case "response.incomplete": {
        const response = object(event.response);
        finish(response);
        const reason = object(response?.incomplete_details)?.reason;
        finishReason = reason === "max_output_tokens" ? "length" : typeof reason === "string" ? reason : "incomplete";
        return true;
      }
      case "response.failed":
        throw failure(object(object(event.response)?.error));
      case "error":
        throw failure(event);
      default:
        return false;
    }
  };

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  try {
    while (!ended) {
      const { done: closed, value } = await reader.read();
      if (closed) throw new ChatProtocolError("Stream ended before completion");
      handlers.onBytes();
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_FRAME_CHARS) throw new ChatProtocolError("provider stream frame exceeded the size limit");
      let newline: number;
      while (!ended && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        let event: Record<string, unknown> | undefined;
        try { event = object(JSON.parse(line.slice(5).trim())); }
        catch { throw new ChatProtocolError("provider stream contained a malformed event"); }
        if (event) ended = consume(event);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return {
    text, reasoning, usage, finishReason,
    toolCalls: calls.finish(finishReason, false),
    protocolReasoning: "",
    protocolReasoningDetails: [],
    responseOutput: [...done.entries()].sort(([a], [b]) => a - b).map(([, item]) => item),
  };
}
