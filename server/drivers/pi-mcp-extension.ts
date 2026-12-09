// pi's MCP client: pi core ships none ("does not include built-in MCP"), so this extension, loaded with
// `-e`, mounts every server in the OMB_MCP_CONFIG file as pi tools. OpenMausBot's proxies speak raw
// JSON-RPC 2.0 over stdio, one frame per line, without Content-Length framing.
import { Type, type TObjectOptions, type TSchema, type TSchemaOptions } from "typebox";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { allowsTool, canUseMcpServer, parseToolScope, type ToolIdentity } from "../../shared/tool-scope.ts";
import { ASK_USER_TOOL, formatQuestionAnswers, MAX_OPTIONS, MAX_QUESTIONS, parseAskQuestions } from "../../shared/ask-question.ts";
import { CALL_TOOL, DESCRIBE_TOOL, SEARCH_TOOL, ToolDirectory, directoryCallTarget, isDirectoryTool, type DirectoryResult } from "../mcp-directory.ts";
import { planToolMenu, type MenuOptions } from "../mcp-tool-menu.ts";
import { REMOTE_MCP_STARTUP_MS } from "../mcp-http.ts";
import { modelVisible, withUiExtension } from "../mcp-app-observer.ts";
import { mcpContentToPiContent, type PiToolContent } from "../mcp-tool-content.ts";
import { AGENTS_TOOL_TIMEOUT_SECONDS } from "./agents-tool-limit.ts";
import { tryCreateDirectPiMcp, type PiMcpClient } from "./pi-direct-mcp.ts";
import { limitCodeOutput, runMcpCode } from "../mcp-code-mode.ts";

interface McpServerDef {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** "local-computer" marks the user's real desktop: every tool on it is gated behind a permission card. */
  scope?: string;
  directory?: boolean;
  /** How long a command server gets to start; MCP_STARTUP_TIMEOUT_MS when absent. */
  startupMs?: number;
}

/** The server the tool search's own tools are named under. */
const SEARCH_SERVER = "mcp";
/** Built-ins always listed up front, lower first: the agents server, then the computer, then the browser. Other built-ins
 * (composio, own_apps, device, email, data) compete under the menu's character budget and fall back to mcp_search_tools. */
const PI_CORE_SERVERS: Readonly<Record<string, number>> = { agents: 0, computer: 1, browser: 2 };

interface McpConfig {
  codeMode?: boolean;
  mcpServers?: Record<string, McpServerDef>;
  toolScope?: unknown;
  scopeReadyPath?: string;
  approvalMode?: string;
  /** Register the ask_user tool: the driver sets it when the turn may ask. */
  askUser?: boolean;
  /** Lists the tools that fit up front and reaches the rest through one tool search; without it every tool is listed. */
  menu?: MenuOptions;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  /** `_meta.ui` decides whether a tool is model-visible and whether it has an app; kept so this
   * client filters app-only tools and preserves the app payload for the host, as the gate does. */
  _meta?: unknown;
}

interface McpCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: unknown;
}

interface ConvertedMcpResult {
  content: PiToolContent[];
  isError: boolean;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
}

interface PiToolContext {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    // Dialogs resolve undefined when dismissed, timed out or aborted.
    select?(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    input?(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  };
}

interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
  /** Pi 1.0+: declared to the model and never callable from other tools, as Pi documents for tools that ask the user. */
  exposure?: "model-only";
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    context: PiToolContext,
  ): Promise<{ content: PiToolContent[]; details: Record<string, unknown>; structuredContent?: unknown; isError?: boolean }>;
}

/** The slice of Pi 0.84's ExtensionAPI this standalone file uses; the user's installed Pi supplies it. */
interface PiExtensionApi {
  registerTool(definition: PiToolDefinition): void;
  on(event: string, handler: (event?: Record<string, unknown>, context?: { abort?(): void }) => unknown): void;
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): void;
}

const MCP_STARTUP_TIMEOUT_MS = 8_000;
const MCP_TOOL_TIMEOUT_MS = AGENTS_TOOL_TIMEOUT_SECONDS * 1000;
const MCP_MAX_LIST_PAGES = 100;
const MCP_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const TOOL_OUTPUT_MAX_BYTES = 50 * 1024;
const TOOL_OUTPUT_MAX_LINES = 2_000;
const TOOL_NAME_MAX_LENGTH = 64;
const SHELL_DEFAULT_TIMEOUT_SECONDS = 120;
const SHELL_MAX_TIMEOUT_SECONDS = 900;

/** A server answered with a JSON-RPC error (as opposed to timing out or aborting), so a capability
 * it refused can be retried without it. */
class McpRequestRefused extends Error {}

export class StdioMcp {
  private child: ChildProcessWithoutNullStreams;
  private buf = "";
  private nextId = 1;
  private disposed = false;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly remote: boolean;
  private readonly startupMs: number;
  private listDeadline: number | undefined;

  constructor(def: McpServerDef) {
    this.remote = def.directory === true;
    this.startupMs = typeof def.startupMs === "number" && Number.isFinite(def.startupMs) && def.startupMs > 0 ? def.startupMs : MCP_STARTUP_TIMEOUT_MS;
    this.child = spawn(def.command, def.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...def.env },
      windowsHide: true,
    });
    this.child.stderr.on("data", () => {
      /* best-effort drain so a chatty server never blocks */
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", (err) => this.closeWithError(err));
    // A server that starts and then dies emits `exit`, never `error`.
    this.child.on("exit", (code) => this.closeWithError(new Error(`MCP server exited (code ${code ?? "?"})`)));
    // A write to a dead child errors asynchronously; an unhandled stream error would kill pi.
    this.child.stdin.on("error", () => this.closeWithError(new Error("MCP server stdin closed")));
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private closeWithError(err: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(err);
    try {
      this.child.kill();
    } catch {}
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MCP_MAX_FRAME_BYTES) {
        this.closeWithError(new Error(`MCP frame exceeded ${MCP_MAX_FRAME_BYTES} bytes`));
        return;
      }
      let msg: { id?: unknown; method?: unknown; error?: { message?: string }; result?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new McpRequestRefused(msg.error.message ?? "MCP error"));
        else p.resolve(msg.result);
        continue;
      }
      if (msg.id !== undefined && typeof msg.method === "string") {
        try {
          this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Client method not supported" } });
        } catch (err) {
          this.closeWithError(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
    }
    if (Buffer.byteLength(this.buf, "utf8") > MCP_MAX_FRAME_BYTES) {
      this.closeWithError(new Error(`MCP frame exceeded ${MCP_MAX_FRAME_BYTES} bytes without a newline`));
    }
  }

  private write(frame: unknown): void {
    if (this.disposed || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new Error("MCP server stdin is closed");
    }
    this.child.stdin.write(JSON.stringify(frame) + "\n");
  }

  private call(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error("MCP client is closed"));
    if (signal?.aborted) return Promise.reject(new Error(`MCP ${method} aborted`));

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const cancel = (reason: string) => {
        this.pending.delete(id);
        try {
          this.notify("notifications/cancelled", { requestId: id, reason });
        } catch {}
        settle(() => reject(new Error(reason)));
      };
      const onAbort = () => cancel(`MCP ${method} aborted`);
      const timer = setTimeout(() => cancel(`MCP ${method} timed out after ${timeoutMs}ms`), timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => settle(() => resolve(value)),
        reject: (err) => settle(() => reject(err)),
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.pending.delete(id);
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
  }

  private notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** `advertiseUi` adds the MCP Apps extension to the handshake (the same `withUiExtension` the
   * gate and the chat client use), so a server that adapts to the client capability sends its app
   * `_meta`. A server that refuses the extension is reconnected without it, exactly as the gate
   * does, so a strict server keeps working. */
  async init(advertiseUi = false): Promise<void> {
    const budget = this.remote ? REMOTE_MCP_STARTUP_MS : this.startupMs;
    this.listDeadline = this.remote ? Date.now() + budget : undefined;
    const handshake = {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "openmausbot-pi", version: "1" },
    };
    if (advertiseUi) {
      try {
        await this.call("initialize", withUiExtension(handshake), budget);
      } catch (err) {
        // Only a server that refused the extension is retried; a timeout must not double the budget.
        if (!(err instanceof McpRequestRefused)) throw err;
        await this.call("initialize", handshake, budget);
      }
    } else {
      await this.call("initialize", handshake, budget);
    }
    this.notify("notifications/initialized");
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seenCursors = new Set<string>();
    const deadline = this.listDeadline ?? Date.now() + this.startupMs;
    let cursor: string | undefined;
    for (let page = 0; page < MCP_MAX_LIST_PAGES; page += 1) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const res = (await this.call(
        "tools/list",
        cursor ? { cursor } : {},
        remainingMs,
      )) as { tools?: unknown; nextCursor?: unknown } | undefined;
      if (!Array.isArray(res?.tools)) throw new Error("MCP tools/list returned no tools array");
      tools.push(...(res.tools as McpTool[]));
      if (typeof res.nextCursor !== "string" || !res.nextCursor) return tools;
      if (seenCursors.has(res.nextCursor)) throw new Error("MCP tools/list repeated a pagination cursor");
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
    }
    throw new Error(`MCP tools/list exceeded ${MCP_MAX_LIST_PAGES} pages`);
  }

  /** Text is bounded so a remote server cannot flood the model context. Every content kind is
   * converted (never silently dropped), and `structuredContent`/`_meta` ride along for the host. */
  async callTool(name: string, args: unknown, signal?: AbortSignal, fullResult = false): Promise<ConvertedMcpResult> {
    const res = (await this.call(
      "tools/call",
      { name, arguments: args ?? {} },
      MCP_TOOL_TIMEOUT_MS,
      signal,
    )) as McpCallResult | undefined;
    const converted = mcpContentToPiContent(res?.content);
    const text = converted
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    const images = converted.filter((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image");
    // A structured result without content blocks is shown as its JSON, so the model sees it too.
    const fallback = res?.structuredContent !== undefined
      ? JSON.stringify(res.structuredContent, null, 2)
      : "(empty result)";
    const fullText = text || (images.length ? "" : fallback);
    const boundedText = fullResult ? fullText : truncateToolText(fullText);
    return {
      content: [...(boundedText ? [{ type: "text" as const, text: boundedText }] : []), ...images],
      isError: Boolean(res?.isError),
      ...(res?.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
      ...(res?._meta && typeof res._meta === "object" && !Array.isArray(res._meta)
        ? { _meta: res._meta as Record<string, unknown> }
        : {}),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error("MCP client disposed"));
    try {
      this.child.kill();
    } catch {}
  }
}

interface JsonSchema {
  type?: string | string[];
  title?: unknown;
  description?: unknown;
  default?: unknown;
  const?: unknown;
  enum?: unknown[];
  nullable?: unknown;
  anyOf?: unknown[];
  oneOf?: unknown[];
  allOf?: unknown[];
  items?: unknown | unknown[];
  prefixItems?: unknown[];
  properties?: Record<string, unknown>;
  required?: unknown;
  additionalProperties?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  exclusiveMinimum?: unknown;
  exclusiveMaximum?: unknown;
  multipleOf?: unknown;
  minLength?: unknown;
  maxLength?: unknown;
  pattern?: unknown;
  format?: unknown;
  minItems?: unknown;
  maxItems?: unknown;
  uniqueItems?: unknown;
  minProperties?: unknown;
  maxProperties?: unknown;
}

const SCHEMA_OPTION_KEYS = [
  "title",
  "description",
  "default",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
] as const;

function schemaOptions(schema: JsonSchema): TSchemaOptions {
  const options: TSchemaOptions = {};
  for (const key of SCHEMA_OPTION_KEYS) {
    const value = schema[key];
    if (value !== undefined) Reflect.set(options, key, value);
  }
  return options;
}

function isSchemaObject(value: unknown): value is JsonSchema {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function primitiveLiteral(value: unknown): TSchema | null {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return Type.Literal(value);
  }
  if (value === null) return Type.Null();
  return null;
}

function withNullable(schema: TSchema, nullable: unknown): TSchema {
  return nullable === true ? Type.Union([schema, Type.Null()]) : schema;
}

function collectObjectShape(schema: JsonSchema): { properties: Record<string, unknown>; required: Set<string> } {
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();

  const visit = (candidate: unknown, mode: "root" | "all" | "choice") => {
    if (!isSchemaObject(candidate)) return;
    for (const branch of candidate.allOf ?? []) visit(branch, mode === "choice" ? "choice" : "all");
    for (const branch of [...(candidate.anyOf ?? []), ...(candidate.oneOf ?? [])]) visit(branch, "choice");
    for (const [key, value] of Object.entries(candidate.properties ?? {})) {
      if (mode === "root" || properties[key] === undefined) properties[key] = value;
    }
    if (mode !== "choice" && Array.isArray(candidate.required)) {
      for (const key of candidate.required) if (typeof key === "string") required.add(key);
    }
  };

  visit(schema, "root");
  return { properties, required };
}

function objectSchema(schema: JsonSchema, root = false): TSchema {
  const { properties, required } = collectObjectShape(schema);
  const converted: Record<string, TSchema> = {};
  for (const [key, value] of Object.entries(properties)) {
    const nested = nestedTypebox(value);
    converted[key] = required.has(key) ? nested : Type.Optional(nested);
  }
  const options: TObjectOptions = schemaOptions(schema);
  if (typeof schema.additionalProperties === "boolean") {
    options.additionalProperties = schema.additionalProperties;
  } else if (isSchemaObject(schema.additionalProperties)) {
    options.additionalProperties = nestedTypebox(schema.additionalProperties);
  }
  const object = Type.Object(converted, options);
  return root ? object : withNullable(object, schema.nullable);
}

function nestedTypebox(schema: unknown): TSchema {
  if (!isSchemaObject(schema)) return Type.Any();
  const options = schemaOptions(schema);

  const literal = primitiveLiteral(schema.const);
  if (literal) return withNullable(literal, schema.nullable);

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.every((value) => typeof value === "string")) {
      // `{type:"string", enum}` works across Google/OpenAI/Anthropic; Google's tool API rejects Type.Union of literals.
      return withNullable(Type.String({ ...options, enum: schema.enum }), schema.nullable);
    }
    const literals = schema.enum.map(primitiveLiteral).filter((value): value is TSchema => value !== null);
    if (literals.length === schema.enum.length) {
      const union = literals.length === 1 ? literals[0] : Type.Union(literals, options);
      return withNullable(union, schema.nullable);
    }
  }

  if (Array.isArray(schema.type)) {
    const variants = schema.type.map((type) => nestedTypebox({ ...schema, type, nullable: false }));
    return variants.length === 1 ? variants[0] : Type.Union(variants, options);
  }

  if (schema.type === "object" || schema.properties) return objectSchema(schema);

  const choice = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(choice) && choice.length > 0) {
    const variants = choice.map(nestedTypebox);
    return withNullable(variants.length === 1 ? variants[0] : Type.Union(variants, options), schema.nullable);
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const variants = schema.allOf.map(nestedTypebox);
    return withNullable(variants.length === 1 ? variants[0] : Type.Intersect(variants, options), schema.nullable);
  }

  switch (schema.type) {
    case "string":
      return withNullable(Type.String(options), schema.nullable);
    case "number":
      return withNullable(Type.Number(options), schema.nullable);
    case "integer":
      return withNullable(Type.Integer(options), schema.nullable);
    case "boolean":
      return withNullable(Type.Boolean(options), schema.nullable);
    case "null":
      return Type.Null();
    case "array": {
      const tupleItems = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : undefined);
      const value = tupleItems
        ? Type.Tuple(tupleItems.map(nestedTypebox), options)
        : Type.Array(schema.items ? nestedTypebox(schema.items) : Type.Any(), options);
      return withNullable(value, schema.nullable);
    }
    default:
      return Type.Any();
  }
}

/** Best-effort JSON Schema → TypeBox. Pi/provider tool serialization rejects a root schema without
 * `type: "object"`, so the root is always an object. */
export function toTypebox(schema: unknown): TSchema {
  return objectSchema(isSchemaObject(schema) ? schema : {}, true);
}

/** pi tool names are lowercase snake identifiers; prefixed with the server so two servers never collide. */
function sanitizeToolName(server: string, tool: string): string {
  const raw = `${server}_${tool}`.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return raw.slice(0, TOOL_NAME_MAX_LENGTH) || "mcp_tool";
}

export function allocateToolName(server: string, tool: string, used: Set<string>): string {
  const base = sanitizeToolName(server, tool);
  let candidate = base;
  for (let suffixNumber = 2; used.has(candidate); suffixNumber += 1) {
    const suffix = `_${suffixNumber}`;
    candidate = `${base.slice(0, Math.max(1, TOOL_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
  }
  return candidate;
}

export function truncateToolText(text: string): string {
  const lines = text.split("\n");
  const lineLimited = lines.slice(0, TOOL_OUTPUT_MAX_LINES).join("\n");
  const bytes = Buffer.from(lineLimited, "utf8");
  let byteEnd = Math.min(bytes.length, TOOL_OUTPUT_MAX_BYTES);
  while (byteEnd > 0 && byteEnd < bytes.length && (bytes[byteEnd] & 0xc0) === 0x80) byteEnd -= 1;
  const content = bytes.subarray(0, byteEnd).toString("utf8");
  const truncatedByLines = lines.length > TOOL_OUTPUT_MAX_LINES;
  const truncatedByBytes = bytes.length > TOOL_OUTPUT_MAX_BYTES;
  if (!truncatedByLines && !truncatedByBytes) return content;
  const reasons = [
    ...(truncatedByLines ? [`${TOOL_OUTPUT_MAX_LINES}-line limit`] : []),
    ...(truncatedByBytes ? [`${TOOL_OUTPUT_MAX_BYTES / 1024}KB limit`] : []),
  ];
  return `${content}\n\n[MCP output truncated: ${reasons.join(" and ")}. Refine the request for less output.]`;
}

function summarizeParams(params: unknown): string {
  try {
    const s = JSON.stringify(params ?? {});
    return s === "{}" ? "" : s.slice(0, 300);
  } catch {
    return "";
  }
}

const ASK_USER_NOT_ANSWERED = "The person did not answer this question. Do not guess an answer; ask again later or proceed without it.";

/** The shared ask_user tool over Pi's own dialogs: in RPC mode each select is one question card, asked in turn.
 * A select takes one pick, so a multiSelect call is refused rather than answered with one. */
function askUserTool(allowed: () => boolean): PiToolDefinition {
  return {
    name: ASK_USER_TOOL,
    label: "Ask the person",
    description:
      "Ask the person questions when the decision is theirs. Offer concrete options where they exist; they can always answer in their own words. Ask up to six questions in one call rather than one at a time. Each question takes one answer.",
    parameters: Type.Object({
      questions: Type.Array(Type.Object({
        question: Type.String({ description: "The question to show the person." }),
        options: Type.Optional(Type.Array(
          Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }),
          { maxItems: MAX_OPTIONS, description: "Suggested answers; the person picks one or writes their own." },
        )),
      }), { minItems: 1, maxItems: MAX_QUESTIONS }),
    }),
    exposure: "model-only",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!allowed()) throw new Error("Tool selection excludes this tool");
      const raw = (params as { questions?: unknown } | null)?.questions;
      if (Array.isArray(raw) && raw.some((entry) => (entry as { multiSelect?: unknown } | null)?.multiSelect === true)) {
        throw new Error("This engine takes one answer per question. Ask a single-choice question instead; the person can still name several things in their own words.");
      }
      const questions = parseAskQuestions(params);
      if (!questions) {
        throw new Error("The ask_user arguments are malformed: pass a questions array of one to six questions, each with a question string and at most twelve options carrying a label. Ask again with valid arguments.");
      }
      const answers: string[][] = [];
      for (const question of questions) {
        const labels = question.options.map((option) => option.label);
        // pi's select carries bare strings, so option descriptions go under the question and the labels stay exact.
        const described = question.options.filter((option) => option.description);
        const title = described.length
          ? `${question.question}\n\n${described.map((option) => `${option.label}: ${option.description}`).join("\n")}`
          : question.question;
        const answer = labels.length
          ? await ctx.ui.select?.(title, labels, { signal })
          : await ctx.ui.input?.(question.question, undefined, { signal });
        if (!answer?.trim()) break;
        answers.push([answer.trim()]);
      }
      if (!answers.length) throw new Error(ASK_USER_NOT_ANSWERED);
      const unanswered = answers.length < questions.length
        ? "\n\nThe person did not answer the other questions. Do not guess their answers."
        : "";
      return { content: [{ type: "text", text: formatQuestionAnswers(questions, answers) + unanswered }], details: {} };
    },
  };
}

export default async function (pi: PiExtensionApi): Promise<void> {
  const configPath = process.env.OMB_MCP_CONFIG;
  if (!configPath) return;

  let config: McpConfig;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8")) as McpConfig;
  } catch {
    throw new Error("OpenMausBot Pi MCP configuration could not be read");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("OpenMausBot Pi MCP configuration is invalid");
  const parsed = parseToolScope(config.toolScope);
  if (!parsed.ok) throw new Error(parsed.error);
  const scope = parsed.scope;
  if (scope !== undefined && (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function")) throw new Error("Pi tool selection enforcement APIs are unavailable");

  const used = new Set<string>();
  const identities = new Map<string, ToolIdentity>();
  const directoryTools = new Map<string, string>();
  let enforcementFailed = false;
  const clients: PiMcpClient[] = [];
  const serverEntries = Object.entries(config.mcpServers ?? {}).filter(([name]) => scope === undefined || canUseMcpServer(scope, name));
  const searchTools = new Set<string>();
  const allowed = (name: string) => scope === undefined || searchTools.has(name) || (directoryTools.has(name)
    ? canUseMcpServer(scope, directoryTools.get(name)!)
    : allowsTool(scope, identities.get(name) ?? { kind: "native", name }));

  pi.on("tool_call", (event) => {
    if (scope !== undefined && (enforcementFailed || typeof event?.toolName !== "string" || !allowed(event.toolName))) {
      return { block: true, reason: "Tool selection excludes this tool" };
    }
    if (event?.toolName !== "bash" && event?.toolName !== "powershell") return;
    const input = event.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const args = input as Record<string, unknown>;
    // Pi 1.5 runs the mutated tool_call.input; its native shell timeout is seconds and has no default.
    if (args.timeout === undefined) args.timeout = SHELL_DEFAULT_TIMEOUT_SECONDS;
    if (typeof args.timeout !== "number" || !Number.isFinite(args.timeout) || args.timeout <= 0 || args.timeout > SHELL_MAX_TIMEOUT_SECONDS) {
      return { block: true, reason: `Shell timeout must be in seconds, greater than 0 and at most ${SHELL_MAX_TIMEOUT_SECONDS}. Use 90 for 90 seconds, not 90000. Run longer services in the background and check them with bounded commands.` };
    }
  });

  if (scope !== undefined) {
    const intersect = () => {
      if (enforcementFailed) throw new Error("Pi tool selection enforcement is unavailable");
      try {
        const active = pi.getActiveTools!();
        if (!Array.isArray(active) || active.some((name) => typeof name !== "string")) throw new Error("Pi tool selection enforcement returned an invalid catalog");
        const requested = new Set(active.filter(allowed));
        pi.setActiveTools!([...requested]);
        const selected = pi.getActiveTools!();
        if (!Array.isArray(selected) || selected.some((name) => !requested.has(name))) throw new Error("Pi tool selection enforcement did not apply the active-tool restriction");
        if (config.scopeReadyPath) writeFileSync(config.scopeReadyPath, JSON.stringify({ ok: true, toolScope: scope }), { mode: 0o600 });
        return selected;
      } catch (error) {
        enforcementFailed = true;
        if (config.scopeReadyPath) {
          try { writeFileSync(config.scopeReadyPath, JSON.stringify({ ok: false }), { mode: 0o600 }); } catch { /* A failed receipt cannot grant access. */ }
        }
        throw error;
      }
    };
    for (const event of ["session_start", "session_switch", "model_select", "before_agent_start", "context"]) pi.on(event, () => { intersect(); });
    // Providers serialize tools before this hook, so the final payload is filtered too.
    pi.on("before_provider_request", (event, context) => {
      let selected = new Set<string>();
      try { selected = new Set(intersect()); } catch {
        // Pi catches hook errors: keep the payload empty and block every later execution.
        try { context?.abort?.(); } catch { /* The deny-all payload still applies. */ }
      }
      const declared = (name: string) => selected.has(name) && allowed(name);
      const payload = event?.payload;
      if (!payload || typeof payload !== "object") return payload;
      const body = payload as { tools?: unknown[] };
      if (Array.isArray(body.tools)) body.tools = body.tools.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const tool = value as { name?: string; function?: { name?: string }; functionDeclarations?: Array<{ name?: string }> };
        if (Array.isArray(tool.functionDeclarations)) {
          const functionDeclarations = tool.functionDeclarations.filter((declaration) => typeof declaration.name === "string" && declared(declaration.name));
          return functionDeclarations.length ? [{ ...tool, functionDeclarations }] : [];
        }
        const name = tool.function?.name ?? tool.name;
        return typeof name === "string" && declared(name) ? [tool] : [];
      });
      return payload;
    });
  }

  if (config.askUser === true) {
    const identity: ToolIdentity = { kind: "native", name: ASK_USER_TOOL };
    if (scope === undefined || allowsTool(scope, identity)) {
      pi.registerTool(askUserTool(() => scope === undefined || (!enforcementFailed && allowsTool(scope, identity))));
      // MCP tools are named server_tool; keep one from taking this name.
      used.add(ASK_USER_TOOL);
    }
  }

  const mounts = await Promise.all(
    serverEntries.map(async ([serverName, def]) => {
      if (!def || typeof def.command !== "string" || !def.command.trim()) return { serverName };
      let client: PiMcpClient | undefined;
      try {
        client = tryCreateDirectPiMcp(def, truncateToolText) ?? new StdioMcp(def);
        await client.init(true);
        return { serverName, def, client, tools: await client.listTools() };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[openmausbot-pi-mcp] ${serverName}: ${message}\n`);
        client?.dispose();
        return { serverName };
      }
    }),
  );

  type Mounted = { serverName: string; def: McpServerDef; client: PiMcpClient };
  const run = async (mount: Mounted, toolName: string, params: unknown, target: string | undefined, input: unknown, signal: AbortSignal | undefined, ctx: PiToolContext, rejectDenied = false) => {
    const { serverName, def, client } = mount;
    if (signal?.aborted) throw new Error("Tool call cancelled");
    if (scope !== undefined && (enforcementFailed || (target !== undefined && !allowsTool(scope, { kind: "mcp", server: serverName, name: target }, input ?? {})))) {
      throw new Error("Tool selection excludes this tool");
    }
    // Host tools ask first through pi's native card (ctx.ui.confirm → extension_ui_request).
    if ((def.scope === "local-computer" || (def.scope === "custom" && config.approvalMode !== "full")) && target !== undefined) {
      const allowed = await ctx.ui.confirm(
        def.scope === "local-computer" ? `Allow ${target} on your computer?` : `Allow ${serverName}:${target}?`,
        summarizeParams(input) || `Run ${serverName}:${target}`,
      );
      if (signal?.aborted) throw new Error("Tool call cancelled");
      if (!allowed && rejectDenied) throw new Error("Blocked by the user.");
      if (!allowed) return { content: [{ type: "text" as const, text: "Blocked by the user." }], details: {} };
    }
    const res = await client.callTool(toolName, params, signal, rejectDenied);
    if (res.isError) {
      const message = res.content
        .filter((item): item is { type: "text"; text: string } => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      // Pi marks a custom tool failed only when execute throws.
      throw new Error(message || `MCP tool ${serverName}:${toolName} returned an error`);
    }
    return {
      content: res.content,
      details: { server: serverName, tool: toolName, ...(res._meta ? { meta: res._meta } : {}) },
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  };

  const offered = mounts.flatMap((mount) => {
    if (!mount.client || !mount.def || !mount.tools) return [];
    const { serverName, def } = mount;
    const tools = mount.tools.filter((tool) => {
      if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
        process.stderr.write(`[openmausbot-pi-mcp] ${serverName}: skipped a tool with no valid name\n`);
        return false;
      }
      // App-only tools (`_meta.ui.visibility: ["app"]`) are for the app's own view, never the model.
      // The gate already removes them behind a gate; a directly mounted server is filtered here.
      if (!modelVisible(tool)) return false;
      return scope === undefined || (def.directory === true && isDirectoryTool(tool.name)) || allowsTool(scope, { kind: "mcp", server: serverName, name: tool.name });
    });
    return [{ mount: { serverName, def, client: mount.client }, tools }];
  });
  const menu = config.menu ? planToolMenu(offered.map(({ mount, tools }) => ({ name: mount.serverName, tools: tools.map((tool) => JSON.stringify(tool).length),
    core: mount.def.scope === "custom" ? undefined : PI_CORE_SERVERS[mount.serverName] })), config.menu) : undefined;
  const kept = new Set<PiMcpClient>();
  const searched: Array<{ mount: Mounted; tool: McpTool }> = [];

  if (config.codeMode === true && offered.length) {
    const codeName = "run_mcp_code";
    used.add(codeName);
    searchTools.add(codeName);
    pi.registerTool({
      name: codeName,
      label: "Run MCP code",
      description: "Run JavaScript using mcp.listServers(), mcp.searchTools(query), mcp.call(server, tool, args), or tools.server.tool(args). Return the final result.",
      parameters: Type.Object({ code: Type.String() }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const code = (params as { code?: unknown })?.code;
        if (typeof code !== "string") throw new Error("Code must be a string");
        const result = await runMcpCode(code, {
          listServers: async () => offered.map(({ mount }) => mount.serverName),
          searchTools: async query => offered.flatMap(({ mount, tools }) => tools.filter(tool => `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(query.toLowerCase()))
            .map(tool => ({ server: mount.serverName, ...tool }))),
          callTool: async (server, toolName, args, codeSignal) => {
            if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object");
            const entry = offered.find(({ mount }) => mount.serverName === server);
            const tool = entry?.tools.find(item => item.name === toolName);
            if (!entry || !tool) throw new Error("Tool is not available");
            const directoryTool = entry.mount.def.directory === true && isDirectoryTool(toolName);
            const target = directoryTool ? directoryCallTarget(toolName, args) : toolName;
            if (directoryTool && toolName === CALL_TOOL && !target) throw new Error("Invalid tool call");
            const input = directoryTool && toolName === CALL_TOOL ? (args as { arguments?: unknown } | undefined)?.arguments : args;
            const callSignal = signal ? AbortSignal.any([signal, codeSignal]) : codeSignal;
            return run(entry.mount, toolName, args, target, input, callSignal, ctx, true);
          },
        }, { signal });
        return { content: [{ type: "text" as const, text: limitCodeOutput(result.output + (result.truncated ? "\n[truncated]" : "")) }], details: { truncated: result.truncated } };
      },
    });
    for (const { mount } of offered) kept.add(mount.client);
  }

  for (const [index, { mount, tools }] of offered.entries()) {
    const { serverName, def } = mount;
    const listed = menu ? menu.listed[index]! : tools.length;
    for (const tool of tools.slice(listed)) searched.push({ mount, tool });
    if (listed < tools.length) kept.add(mount.client);
    for (const tool of tools.slice(0, listed)) {
      const toolName = tool.name;
      const identity: ToolIdentity = { kind: "mcp", server: serverName, name: toolName };
      const directoryTool = def.directory === true && isDirectoryTool(toolName);
      const name = allocateToolName(serverName, toolName, used);
      try {
        const parameters = toTypebox(tool.inputSchema);
        pi.registerTool({
          name,
          label: `${serverName}:${toolName}`,
          description: typeof tool.description === "string" ? tool.description : `${toolName} (MCP tool from ${serverName})`,
          parameters,
          execute: (_toolCallId, params, signal, _onUpdate, ctx) => run(mount, toolName, params, directoryTool ? directoryCallTarget(toolName, params) : toolName,
            directoryTool && toolName === CALL_TOOL ? (params as { arguments?: unknown } | undefined)?.arguments : params, signal, ctx),
        });
        used.add(name);
        identities.set(name, identity);
        if (directoryTool) directoryTools.set(name, serverName);
        kept.add(mount.client);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[openmausbot-pi-mcp] ${serverName}:${toolName}: ${message}\n`);
      }
    }
  }
  if (searched.length) registerToolSearch(searched);
  for (const { mount } of offered) {
    if (kept.has(mount.client)) clients.push(mount.client);
    else mount.client.dispose();
  }

  /** One search, describe and call over every tool the menu left out; a call runs as the tool itself would, card and selection included. */
  function registerToolSearch(entries: Array<{ mount: Mounted; tool: McpTool }>): void {
    const catalog = new Map<string, { mount: Mounted; tool: McpTool }>();
    const catalogNames = new Set<string>();
    const directory = new ToolDirectory(entries.map((entry) => {
      const name = allocateToolName(entry.mount.serverName, entry.tool.name, catalogNames);
      catalogNames.add(name);
      catalog.set(name, entry);
      return { ...entry.tool, name };
    }));
    const answer = (result: DirectoryResult) => {
      const text = result.content.map((part) => part.text).join("\n");
      if (result.isError) throw new Error(text);
      return { content: [{ type: "text" as const, text }], details: {} };
    };
    for (const tool of directory.listed({ server: SEARCH_SERVER, servers: [...new Set(entries.map((entry) => entry.mount.serverName))] })) {
      const listed = tool.name as string;
      const name = allocateToolName(SEARCH_SERVER, listed, used);
      pi.registerTool({
        name,
        label: `${SEARCH_SERVER}:${listed}`,
        description: tool.description as string,
        parameters: toTypebox(tool.inputSchema),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          if (listed === SEARCH_TOOL) return answer(await directory.search(params));
          if (listed === DESCRIBE_TOOL) return answer(directory.describe(params));
          const call = directory.call(params);
          if ("answer" in call) return answer(call.answer);
          const entry = catalog.get(call.name)!;
          return run(entry.mount, entry.tool.name, call.arguments, entry.tool.name, call.arguments, signal, ctx);
        },
      });
      used.add(name);
      searchTools.add(name);
    }
  }

  pi.on("session_shutdown", () => {
    for (const c of clients) c.dispose();
    clients.length = 0;
  });
}
