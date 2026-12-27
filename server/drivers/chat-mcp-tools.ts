// Per-turn MCP transport for the Chat Completions runtime: approval is the caller's, and only registered, schema-validated calls arrive here.
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ValidateFunction } from "ajv";
import { stripProviderCredentialEnv, stripWorkspaceCredentialEnv } from "../credential-env.ts";
import type { SendTurnInput } from "../contracts.ts";
import { cloudRole } from "../bot-box/detect.ts";
import { redactSecretsInText } from "../redact.ts";
import { MESSAGE_FILE_MAX_BYTES } from "../message-file.ts";
import { augmentedPath } from "../env-path.ts";
import { mcpCommandEnvironment } from "../mcp-environment.ts";
import { cloudHomeConfigured } from "../cloud-home.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { AGENTS_TOOL_ALIASES } from "../../shared/agents-tool-names.ts";
import { bridgedCallTarget, unbridgedServer } from "./agents-bridge.ts";
import { tryCreateDirectMcpClient, type ChatMcpTransport } from "./chat-direct-mcp.ts";
import { builtInLazyCatalog, lazyCatalogKey, LazyMcpTransport } from "./mcp-lazy-catalog.ts";
import { chatImage, type ChatImagePart } from "./chat-images.ts";
import { CALL_TOOL, DESCRIBE_TOOL, SEARCH_TOOL, ToolDirectory, directoryCallTarget, isDirectoryTool, type CatalogTool, type DirectoryResult } from "../mcp-directory.ts";
import { AppObserver, modelVisible, withUiExtension } from "../mcp-app-observer.ts";
import { appMountFor, mcpStdioServer } from "../mcp-gate-config.ts";
import { REMOTE_MCP_STARTUP_MS, remoteMcpSpec, sameRemoteServerKey } from "../mcp-http.ts";
import { MAX_MCP_SERVERS_TOTAL } from "../mcp-registry.ts";
import { startSlots } from "../start-slots.ts";
import { startCheckTimeout } from "../mcp-start-time.ts";
import { compileToolSchema, schemaProblems, serverToolValidator, type ServerToolCheck } from "../mcp-schema-validator.ts";
import { fitToolList, withoutDanglingReferences } from "../mcp-tool-schema.ts";
import { listsComputerTool } from "../computer-tool-list.ts";
import { HOST_COMPUTER_QUICK_MS, HOST_COMPUTER_READY, hostComputerDidNotStart, hostComputerFailure, hostComputerKey, hostComputerNotice, hostComputerStandIn, hostComputerStarted,
  hostComputerStartupMs, startHostComputer, watchHostComputerStart, type HostComputerStart } from "./chat-host-computer.ts";
import { withHostFiles } from "../local-computer.ts";
import { READ_OPEN_PAGE_ONLY, readsAroundBrowser } from "../browser-tool-shape.ts";
import { planToolMenu } from "../mcp-tool-menu.ts";
import { skippedServerNotice } from "./chat-mcp-notices.ts";
import type { ToolSchemaProfile } from "../tool-schema-profile.ts";
import type { ServerText } from "../../shared/server-text.ts";
import { allowsTool, canUseMcpServer, parseToolScope, type ToolScope } from "../../shared/tool-scope.ts";
import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { CHAT_TOOL_LIMIT, type ToolBudget } from "../../shared/tool-budget.ts";

export { chatToolNotices, joinLateChatTools, refitChatTools, toolLimitNotices, trimmedToolsNotice } from "./chat-mcp-notices.ts";

export interface ChatToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ChatToolResult { text: string; ok: boolean; images?: ChatImagePart[] }
/** How a call is shown and granted. A grant names the exact tool on the server as launched; the
 * person's own computer never gets a session-wide one. */
export interface ChatToolCallView { title: string; /** mcp__<server>__<tool>: the name a saved grant knows it by. */ permissionTool?: string; input: Record<string, unknown>; ask: boolean; grant?: string }
/** A dispatched operation may already have taken effect: never retry it through a new round. */
export class ChatToolSessionError extends Error {}
/** The model called a tool this turn did not list, such as one the tool limit left out. */
export class UnlistedToolError extends Error { constructor() { super("The requested tool was not advertised for this turn"); } }
export interface SkippedChatMcpServer { server: string; reason: string }
/** Configured servers at the same address with the same sign-in as `server`, mounted once under its name. */
export interface MergedChatMcpServers { server: string; same: string[] }
/** A built-in server that listed only its first `listed` of `of` tools, so the turn fits the model's tool limit. */
export interface TrimmedChatMcpServer { server: string; listed: number; of: number }
export interface ChatToolSession {
  definitions: ChatToolDefinition[];
  skipped: SkippedChatMcpServer[];
  trimmed: TrimmedChatMcpServer[];
  merged: MergedChatMcpServers[];
  budget: ToolBudget;
  /** Lists the turn's tools again within `limit`, after a provider refused that many; started servers keep running. */
  refit(limit: number): Promise<void>;
  /** With `background`: lists the tools of servers that finished starting since the last call. The lines say which were
   * skipped and what the tool limit did; undefined when none finished. */
  join(): Promise<string[] | undefined>;
  /** The servers with a tool listed now. */
  listedServers(): string[];
  validate(name: string, args: unknown): void;
  /** Directory reads and OpenMausBot's own agents server need no card; call_tool shows the tool it runs. */
  view(name: string, args: Record<string, unknown>): ChatToolCallView;
  /** True when the tool is read-only (directory search/describe, or MCP readOnlyHint:true) and safe to run in parallel. */
  isReadOnly(name: string, args: Record<string, unknown>): boolean;
  execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ChatToolResult>;
  close(): Promise<void>;
}

type Server = { command: string; args: string[]; env: Record<string, string> };
/** `required`: a server the turn must not run without (see `mustHave` in mountChatTools). */
type RegisteredTool = { client: ChatMcpTransport; server: string; launch: string; builtInBrowser: boolean; agents: boolean; hostComputer: boolean; required: boolean; name: string; schema: ValidateFunction; searched: boolean;
  /** The server marks the call as changing nothing (MCP `annotations.readOnlyHint`), so ending it early has no effect. */ readOnly?: boolean;
  /** Listed from this computer's last start while this one finishes: a call waits for it. */ ready?: Promise<void> };
function chatToolName(server: string, tool: string): string {
  return `${server}_${tool}`.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) || "mcp_tool";
}
const STARTUP_MS = 8_000;
export const CONFIGURED_STARTS_AT_ONCE = 8;
/** On a conversation's first turn in the background, how long the first request waits for servers still starting. */
export const FIRST_TURN_START_GRACE_MS = 3_000;
/** A small Cloud home that is busy can take this long to load Node and a server's own imports. */
const CLOUD_STARTUP_MS = 30_000;
/** Windows starts each of the app's built-ins as its own Electron process, all at once, and scans each new executable first. */
const WINDOWS_BUILT_IN_STARTUP_MS = 20_000;
/** A turn can't run without the agents server, so a slow computer (an older Intel Mac) gets this long for it everywhere. */
const AGENTS_STARTUP_MS = 20_000;
/** A server run as process 1 of a container (`docker run -i`) never sees SIGTERM unless it handles it, and leaves only at
 * end of input. MCP 2026-07-28 (stdio, Shutdown) closes the input first, but a server that saves on SIGTERM then leaves
 * before the signal and saves nothing, so the signal goes first and this is its time to save. */
const END_OF_INPUT_AFTER_TERM_MS = 1_000;
const STARTUP_TIMED_OUT = "MCP startup timed out";
const REQUEST_TIMED_OUT = "MCP request timed out; execution outcome may be uncertain";
/** How much of a server's stderr is kept, and how much of its last line is ever shown. */
const STDERR_TAIL_CHARS = 4_000, STDERR_LINE_CHARS = 300;

/** How the child ended: a signal (SIGKILL) or an exit code says whether it was killed from outside or stopped on its
 * own, which the stderr tail cannot say when a signal left it empty. */
export function mcpExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  const how = signal ?? (code !== null ? `code ${code}` : "");
  return how ? ` (${how})` : "";
}
/** Built-ins a turn can go on without, saying so. A turn can't run without the agents server, nor without a Local VM it
 * was given (mountChatTools `mustHave`). */
const OPTIONAL_BUILT_INS: ReadonlySet<string> = new Set(["computer", "browser", "composio", OWN_APPS_SERVER, "data", "email", "device", "icloudcalendar"]);
/** Built-ins always listed up front: what a computer-use turn acts through, and the connected apps' own search and run tools. */
const CORE_BUILT_INS: ReadonlySet<string> = new Set(["computer", "browser", "composio", OWN_APPS_SERVER]);
/** Optional built-in stdio proxies eligible for cached lazy spawn (spawned only on first tools/call). */
const LAZY_BUILT_INS: ReadonlySet<string> = new Set(["composio", OWN_APPS_SERVER]);

/** Resolves once `work` settles, `ms` pass or `signal` aborts, whichever comes first. */
async function settledWithin(work: Promise<unknown>, ms: number, signal: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout | undefined, stop: (() => void) | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); stop = () => resolve(); signal.addEventListener("abort", stop, { once: true }); });
  try { await Promise.race([work, bound]); } finally { clearTimeout(timer); if (stop) signal.removeEventListener("abort", stop); }
}

/** How long a server that runs a command gets to start here: one of the app's own (`builtIn`) or one the person configured. */
export function mcpStartupMs(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform, builtIn = true): number {
  return cloudRole(env) ? CLOUD_STARTUP_MS : builtIn && platform === "win32" ? WINDOWS_BUILT_IN_STARTUP_MS : STARTUP_MS;
}

/** How long the agents server gets to start: never less than the app's other servers. */
export function agentsStartupMs(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): number {
  return Math.max(mcpStartupMs(env, platform), AGENTS_STARTUP_MS);
}

/** `startupMs` replaces every command server's startup budget (mcpStartupMs, agentsStartupMs), `hostComputerMs` hostComputerStartupMs. `notice` hears, for the person,
 * that this computer's tools did not start, worded once per `conversation`. With `background` and the agents server, setup
 * waits only for the built-ins a turn acts through (agents, a computer, the browser); the rest are listed by `join` once
 * started. `onSettled` hears each server's name once it has listed its tools or failed. */
export interface ChatToolMountOptions {
  startupMs?: number;
  hostComputerMs?: number;
  conversation?: string;
  notice?: (line: { message: string; text: ServerText }) => void;
  background?: boolean;
  /** Started before the first request even with `background`: servers the conversation listed before, since a tool list
   * that changes mid-conversation makes the model read the whole prompt again. */
  waitFor?: ReadonlySet<string>;
  /** With `background`: how long setup also gives every other server to start, on a conversation's first turn, so what
   * starts quickly is in the first request; one still starting after it joins later, with its own startup budget. */
  graceMs?: number;
  /** Ordered non-core servers listed on an earlier turn, kept in pinned order ahead of `rank` for prefix-cache stability. */
  pinned?: readonly string[];
  onSettled?: (server: string) => void;
  /** The model's context window in tokens, for the share of it the tool list may take before the tool search takes over. */
  contextWindow?: number;
  /** The servers the bot used recently, most used first: listed up front ahead of the rest. */
  rank?: readonly string[];
}
const DEFAULT_CALL_MS = 10 * 60_000;
const FRAME_BYTES = 2 * 1024 * 1024;
const OUTPUT_BYTES = 50 * 1024;
/** ask_user, which the runtime lists after the MCP tools. */
const RUNTIME_TOOLS = 1;
/** Past the limit a server is searched, not listed, so this only bounds what one server may offer. */
const SERVER_TOOLS_MAX = 2_000;
const DIRECTORY_SERVER = "mcp";
const MAX_PAGES = 100;
const SCHEMA_BYTES = 64 * 1024;
const CATALOG_BYTES = 1024 * 1024;
const MAX_FRAMES = 10_000;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function aborted(): Error { return new Error("MCP operation cancelled"); }
class McpRequestRefused extends Error {}

/** The refusal text keeps the request's method and the server's error code — never its message, which is
 * the server's own text and may hold anything. */
function mcpRefusalText(method: string | undefined, error: unknown): string {
  const code = object(error) && typeof error.code === "number" && Number.isFinite(error.code) ? error.code : "?";
  return `MCP request failed; inspect the configured integration (method ${method ?? "?"}, JSON-RPC code ${code})`;
}

/** A chat-runtime bot's tools never get the operator's workspace, provider or control-plane credentials; the entry's own env is applied last. */
export function chatMcpEnvironment(serverEnv: Record<string, string>, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env); stripProviderCredentialEnv(env);
  return mcpCommandEnvironment(env, serverEnv);
}

export class ChatMcpClient {
  private readonly frameBytes: number;
  private child: ReturnType<typeof spawnCli>;
  private buffer = "";
  private bufferBytes = 0;
  private nextId = 1;
  private frames = 0;
  private closed = false;
  private closing?: Promise<void>;
  private failure?: string;
  private cleanup?: { elapsed: number; stopped: boolean };
  private stderrTail = "";
  private readonly configured: string[];
  /** Where a failed start stopped, for the log line that reports it. */
  startupPhase?: string;
  private pending = new Map<number, { method: string; cancel(): void; resolve(value: unknown): void; reject(error: Error, matched?: boolean): void }>();

  /** `configured`: a server the person set up, whose own environment passes the bot box as theirs. */
  constructor(server: Server, computerUse = false, configured = false) {
    this.frameBytes = computerUse ? 32 * 1024 * 1024 : FRAME_BYTES;
    this.configured = Object.values(server.env).filter((value) => value.length >= 6);
    try {
      // The desktop shell inherits Finder's bare PATH, where `npx`-style servers cannot find `node`.
      this.child = spawnCli(server.command, server.args, {
        stdio: ["pipe", "pipe", "pipe"], env: chatMcpEnvironment(server.env),
        ...(configured ? { box: { allowEnv: Object.keys(server.env), configured: true } } : {}),
      }, "bot");
    } catch { throw new Error("MCP server could not start; check its command and installation"); }
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.on("data", (chunk: Buffer | string) => { this.stderrTail = `${this.stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS); });
    this.child.on("error", () => this.fail(new Error("MCP server could not start; check its command and installation")));
    // "close" follows the last of its output, so what it said on the way out is read first; a helper still holding stderr doesn't hold this up.
    this.child.on("exit", (code, signal) => {
      const stop = () => this.fail(new Error(`MCP server exited before the session closed${mcpExitStatus(code, signal)}.${this.lastWords()}`));
      this.child.once("close", stop);
      setTimeout(stop, 200).unref();
    });
    this.child.stdin.on("error", () => this.fail(new Error("MCP server input closed")));
  }

  /** The last line the server wrote to stderr, for saying why it stopped. Stderr can hold credentials, so its configured
   * values and anything shaped like a secret are masked first, and a line cut off by the tail is never shown. */
  private lastWords(): string {
    const whole = this.stderrTail.length >= STDERR_TAIL_CHARS ? this.stderrTail.slice(this.stderrTail.indexOf("\n") + 1 || this.stderrTail.length) : this.stderrTail;
    const masked = this.configured.reduce((text, value) => text.split(value).join("[redacted]"), whole);
    const line = redactSecretsInText(masked).split("\n").map((entry) => entry.trim()).filter(Boolean).at(-1);
    return line ? ` It last said: ${line.slice(0, STDERR_LINE_CHARS)}` : "";
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error.message;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    void this.close().catch(() => {});
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const started = performance.now();
    const inFlight = [...this.pending.values()].some((entry) => entry.method === "tools/call");
    for (const entry of this.pending.values()) {
      entry.cancel();
      entry.reject(new Error("MCP session closed"));
    }
    this.closed = true;
    this.pending.clear();
    this.buffer = "";
    this.bufferBytes = 0;
    // Windows reaps the tree via taskkill /T, which can exceed shorter budgets on a loaded machine;
    // elsewhere the budget is the TERM grace before KILL, not a verdict race, so it stays short.
    const windows = process.platform === "win32";
    // destroy, not end: a request still being written is dropped, where end would wait for the server to read it.
    const endOfInput = windows ? undefined : setTimeout(() => this.child.stdin.destroy(), END_OF_INPUT_AFTER_TERM_MS).unref();
    this.closing = killCliTree(this.child, windows ? 15_000 : 5_000).catch(() => false).then((stopped) => {
      clearTimeout(endOfInput);
      this.cleanup = { elapsed: Math.round(performance.now() - started), stopped };
      if (stopped) return;
      if (!inFlight) {
        console.warn("chat-mcp: shutdown could not be confirmed within its budget; no call was in flight, so the turn outcome is unaffected");
        return;
      }
      throw new Error("MCP server shutdown could not be confirmed; execution outcome may be uncertain");
    });
    return this.closing;
  }

  private write(frame: unknown, callback?: (error?: Error | null) => void): void {
    if (this.closed || !this.child.stdin.writable || this.child.stdin.destroyed) throw new Error("MCP session closed");
    const encoded = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(encoded) > this.frameBytes) throw new Error("MCP request exceeds the frame limit");
    this.child.stdin.write(encoded, callback);
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    // A chunk with no line end only grows the frame: count its bytes alone, since rescanning the whole buffer for each
    // chunk of a frame tens of megabytes long is quadratic (seconds of this thread for one big screenshot).
    if (!chunk.includes("\n")) {
      this.bufferBytes += Buffer.byteLength(chunk);
      if (this.bufferBytes > this.frameBytes) this.fail(new Error("MCP response exceeds the frame limit"));
      return;
    }
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (++this.frames > MAX_FRAMES) return this.fail(new Error("MCP session exceeded the response frame count limit"));
      if (Buffer.byteLength(line) > this.frameBytes) return this.fail(new Error("MCP response exceeds the frame limit"));
      if (!line.trim()) continue;
      let message: unknown;
      try { message = JSON.parse(line); }
      catch { return this.fail(new Error("MCP server returned invalid JSON")); }
      if (!object(message) || message.jsonrpc !== "2.0") return this.fail(new Error("MCP server returned an invalid RPC envelope"));
      if (typeof message.method === "string") {
        if (typeof message.id === "number" || typeof message.id === "string") {
          try { this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client method not supported" } }); }
          catch { return this.fail(new Error("MCP server input closed")); }
        }
        continue;
      }
      if (typeof message.id !== "number") return this.fail(new Error("MCP server returned an invalid response ID"));
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      if ("error" in message) entry.reject(new McpRequestRefused(mcpRefusalText(entry.method, message.error)), true);
      else if (!("result" in message)) entry.reject(new Error("MCP response has no result"), true);
      else entry.resolve(message.result);
    }
    this.bufferBytes = Buffer.byteLength(this.buffer);
    if (this.bufferBytes > this.frameBytes) this.fail(new Error("MCP response exceeds the frame limit"));
  }

  async call(method: string, params: unknown, signal: AbortSignal, timeout: number, keepOnRefusal = false, startupMs?: number, keepOnTimeout = false): Promise<unknown> {
    const id = this.nextId++;
    const started = performance.now();
    const timedOut = startupMs === undefined ? REQUEST_TIMED_OUT : STARTUP_TIMED_OUT;
    let writeState = "not attempted";
    let matched = false;
    try {
      if (signal.aborted) throw aborted();
      if (this.closed) throw new Error(this.failure ?? "MCP session closed");
      if (timeout <= 0) throw new Error(timedOut);
      return await new Promise((resolve, reject) => {
        const finish = (error?: Error, value?: unknown) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          this.pending.delete(id);
          if (error) reject(error); else resolve(value);
        };
        const cancel = () => {
          // MCP cancellation excludes initialize, including when its wait times out or the transport closes.
          if (method === "initialize" || writeState === "failed" || writeState === "not attempted") return;
          try { this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Cancelled" } }); }
          catch {}
        };
        const onAbort = () => { cancel(); finish(aborted()); };
        const timer = setTimeout(() => { cancel(); finish(new Error(timedOut)); }, timeout);
        timer.unref();
        signal.addEventListener("abort", onAbort, { once: true });
        this.pending.set(id, { method, cancel, resolve: (value) => finish(undefined, value), reject: (error, received = false) => {
          matched = received;
          finish(error);
        } });
        try {
          writeState = "pending";
          this.write({ jsonrpc: "2.0", id, method, params }, (error) => { writeState = error ? "failed" : "completed"; });
        } catch {
          writeState = "failed";
          finish(new Error("MCP request could not be sent"));
        }
      });
    } catch (error) {
      if (keepOnRefusal && error instanceof McpRequestRefused) throw error;
      const elapsed = Math.round(performance.now() - started);
      const atFailure = writeState;
      // A read-only call that timed out may leave the server usable: the id is forgotten, so a late answer is dropped.
      if (!(keepOnTimeout && error instanceof Error && error.message === REQUEST_TIMED_OUT)) await this.close().catch(() => {});
      if (startupMs === undefined || !(error instanceof Error)) throw error;
      // Where startup stopped is for the server log; the person and the model keep the short reason.
      const { elapsed: cleanupMs, stopped } = this.cleanup!;
      this.startupPhase = `${method} request ${id}, startup budget ${startupMs}ms, request budget ${timeout}ms, pipe write ${atFailure}, ` +
        `matching response ${matched ? "received" : "absent"}, request elapsed ${elapsed}ms, cleanup ${stopped ? "confirmed" : "unconfirmed"} in ${cleanupMs}ms`;
      throw error;
    }
  }

  async tools(signal: AbortSignal, include: (tool: unknown) => boolean = () => true, startupMs = STARTUP_MS, observer?: AppObserver): Promise<unknown[]> {
    const deadline = performance.now() + startupMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const handshake = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "openmausbot-chat", version: "1" } };
    let initialized: unknown;
    if (observer?.mount.extension) {
      try { initialized = await this.call("initialize", withUiExtension(handshake), signal, remaining(), true, startupMs); }
      catch (error) {
        if (!(error instanceof McpRequestRefused)) throw error;
        initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
      }
    } else {
      initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
    }
    if (!object(initialized)) throw new Error("MCP initialization returned an invalid result");
    observer?.initialized(initialized);
    if (signal.aborted) throw aborted();
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    const tools: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.call("tools/list", cursor ? { cursor } : {}, signal, remaining(), false, startupMs);
      if (!object(result) || !Array.isArray(result.tools)) throw new Error("MCP tools/list returned an invalid result");
      observer?.listed(result);
      tools.push(...result.tools.filter((tool) => modelVisible(tool) && include(tool)));
      if (tools.length > SERVER_TOOLS_MAX) throw new Error(`MCP server offers more than ${SERVER_TOOLS_MAX} tools`);
      if (result.nextCursor === undefined) return tools;
      if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor)) throw new Error("MCP tools/list returned an invalid pagination cursor");
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error("MCP tools/list exceeded the pagination limit");
  }
}

function preview(bytes: Buffer): string {
  let end = OUTPUT_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString();
}

function boundedText(value: string, bytes = Buffer.from(value)): string {
  if (bytes.length <= OUTPUT_BYTES) return value;
  return `${preview(bytes)}\n[MCP result truncated at 50KB; request less output.]`;
}

/** Folder, inside the bot's working folder, that keeps tool results too big to show the model whole. */
export const SAVED_RESULTS_FOLDER = "mcp-results";
/** Only the newest saved results are kept, so repeated big results cannot fill the disk. */
export const SAVED_RESULTS_KEPT = 20;
const SAVED_RESULT_NAME = /^result-.+-(\d+)-[0-9a-f]{6}\.txt$/;

/** The file just written (`keep`) is never removed, even if the clock went back. */
async function pruneSavedResults(dir: string, keep: string): Promise<void> {
  const saved = (await readdir(dir)).flatMap((name) => {
    const match = name === keep ? null : SAVED_RESULT_NAME.exec(name);
    return match ? [{ name, at: Number(match[1]) }] : [];
  }).sort((a, b) => b.at - a.at);
  await Promise.all(saved.slice(SAVED_RESULTS_KEPT - 1).map(({ name }) => unlink(join(dir, name))));
}

/** A result over the limit is kept whole (secrets masked by `scrub`) in `folder`/mcp-results and the model reads its start and the file's path.
 * Without a folder, when the file cannot be written, or when it is over the attach limit, it is cut as before. */
async function savedOrBounded(value: string, tool: string, folder: string | undefined, scrub: (text: string) => string): Promise<string> {
  const bytes = Buffer.from(value);
  if (bytes.length <= OUTPUT_BYTES || !folder) return boundedText(value, bytes);
  try {
    const dir = join(folder, SAVED_RESULTS_FOLDER);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Security: never follow a link the folder's contents put here to write outside the working folder.
    if (!(await lstat(dir)).isDirectory()) throw new Error("not a folder");
    const name = `result-${tool}-${Date.now()}-${randomBytes(3).toString("hex")}.txt`, file = join(dir, name);
    // Key-shaped values are masked before the result reaches disk, as for every other kept tool result.
    const kept = scrub(value);
    // A file over the attach limit could not be attached, so it is cut as before.
    if (Buffer.byteLength(kept) > MESSAGE_FILE_MAX_BYTES) return boundedText(value, bytes);
    await writeFile(file, kept, { flag: "wx", mode: 0o600 });
    await pruneSavedResults(dir, name).catch(() => {});
    const kb = Math.ceil(bytes.length / 1024), masked = kept === value ? "" : " (secret-looking values in it are masked)";
    return `${preview(bytes)}\n[MCP result is ${kb}KB; only the first 50KB is shown above. The full result is saved in ${file}${masked}]`;
  } catch {
    return boundedText(value, bytes);
  }
}

/** Smaller models fill optional fields with "" instead of omitting them; for these a blank means omitted. */
const BUILT_IN_BROWSER_BLANK_MEANS_OMITTED: Record<string, readonly string[]> = {
  agent_browser_read: ["url"],
  agent_browser_screenshot: ["ref", "selector"],
};

const ROUTE_LOOPBACK = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/iu;

/** A screenshot names one target; a model that fills `ref` and `selector` (or a point) means the first, and the rest
 * would otherwise fail the call as "Pass only one of ref, selector, or x and y." */
export function normalizeBuiltInBrowserArgs(tool: string, args: unknown): void {
  if (!object(args)) return;
  for (const field of BUILT_IN_BROWSER_BLANK_MEANS_OMITTED[tool] ?? []) {
    const value = args[field];
    if (typeof value === "string" && !value.trim()) delete args[field];
  }
  if (tool !== "agent_browser_screenshot") return;
  if (args.ref !== undefined && args.selector !== undefined) delete args.selector;
  if (args.ref !== undefined || args.selector !== undefined) { delete args.x; delete args.y; }
}

/** On a self-hosted server the browser runs on the server; 127.0.0.1 there is the server itself, not the person's computer.
 * Say so on the failed navigation instead of leaving only ERR_SOCKS_CONNECTION_FAILED, and point at the LAN address to use.
 * Not on the desktop app, where the browser runs on the person's own computer, nor on a Cloud home, which has no such setting. */
export function loopbackNavigationHint(tool: string, args: unknown, text: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMB_DESKTOP_PARENT === "1" || cloudHomeConfigured(env)) return "";
  if (!/^agent_browser_(?:open|navigate)$/u.test(tool) || !object(args) || typeof args.url !== "string") return "";
  if (!ROUTE_LOOPBACK.test(args.url.trim()) || !/(?:ERR_[A-Z_]+|failed)/u.test(text)) return "";
  return " That address is the loopback of the machine running this browser, not your own computer: open the site by the LAN address it answers on (for example http://192.168.1.20:8188), which must be reachable from the server, and allow it under Settings → Desktops & browser → Built-in browser.";
}

/** agent-browser's read hides `url`: a call whose only misfit is a string url gets the way to read an address instead of the bare schema misfit. */
function readsAddressOnly(tool: RegisteredTool, args: unknown): boolean {
  if (!tool.builtInBrowser || !readsAroundBrowser({ name: tool.name, arguments: args }) || !object(args) || typeof args.url !== "string") return false;
  const { url: _url, ...rest } = args;
  return tool.schema(rest);
}

/** READ_OPEN_PAGE_ONLY with the tool names this chat registered for the browser server. */
function readOpenPageOnly(server: string): string {
  return READ_OPEN_PAGE_ONLY.replace(/agent_browser_(?:open|read)/gu, (tool) => chatToolName(server, tool));
}

function omitBlankDefaults(builtInBrowser: boolean, tool: string, args: unknown) {
  if (!builtInBrowser) return;
  normalizeBuiltInBrowserArgs(tool, args);
}

type CheckedTool = { tool: Record<string, unknown> & { name: string; inputSchema: Record<string, unknown> }; schema: ValidateFunction; check: ServerToolCheck };
type ToolOrigin = Omit<RegisteredTool, "name" | "schema">;
const ARGUMENTS_MISFIT = (tool: string, problems: readonly string[]): string =>
  `Tool arguments do not match the advertised input schema: ${tool}: ${problems.join("; ") || "use its required fields and types"}.`;
const ARGUMENTS_NOT_OBJECT = "arguments must be an object";

function checkedTools(tools: readonly unknown[], server: string): CheckedTool[] {
  const names = new Set<string>();
  return tools.map((tool) => {
    if (!object(tool) || typeof tool.name !== "string" || !tool.name.trim() || names.has(tool.name)) throw new Error("MCP server advertised an invalid or duplicate tool name");
    names.add(tool.name);
    if (!object(tool.inputSchema) || tool.inputSchema.type !== "object") throw new Error("MCP tools require an object input schema");
    if (Buffer.byteLength(JSON.stringify(tool.inputSchema)) > SCHEMA_BYTES) throw new Error("MCP tool schema exceeds the 64KB limit");
    const { validate, check } = serverToolValidator(tool.inputSchema);
    if (check !== "full") console.warn(`chat-mcp: "${server}" tool "${tool.name}": its input schema could not be compiled whole, so ${check === "lenient" ? "calls are checked against its lenient copy and the server checks the rest" : "the server alone checks its arguments"}`);
    return { tool: tool as CheckedTool["tool"], schema: validate, check };
  });
}

function uniqueName(base: string, taken: (name: string) => boolean): string {
  let name = base;
  for (let index = 2; taken(name); index += 1) { const suffix = `_${index}`; name = base.slice(0, 64 - suffix.length) + suffix; }
  return name;
}

/** Under `schemaProfile` the model reads each tool's schema fitted to its provider; calls are still checked against the full one.
 * A tool result over 50KB is saved whole in `resultFolder`, the bot's working folder, after `scrub` masks secrets (see savedOrBounded).
 * `toolLimit` is the most tools the provider takes in one request, ask_user included; null when it takes any number. */
export async function mountChatTools(integrations: SendTurnInput["integrations"], signal: AbortSignal, computerUse = false, toolScope?: ToolScope, callTimeoutMs: number = DEFAULT_CALL_MS,
  schemaProfile?: ToolSchemaProfile, resultFolder?: string, scrub: (text: string) => string = redactSecretsInText, toolLimit: number | null = CHAT_TOOL_LIMIT,
  options: ChatToolMountOptions = {}): Promise<ChatToolSession> {
  const parsed = parseToolScope(toolScope);
  if (!parsed.ok) throw new Error(parsed.error);
  const scope = parsed.scope;
  const servers: Array<[string, Server]> = [];
  const observers = new Map<string, AppObserver>();
  const searchable = new Set<string>();
  const eligible = (server: string) => scope === undefined || canUseMcpServer(scope, server);
  if (computerUse && integrations?.localComputer && eligible("computer")) servers.push(["computer", integrations.localComputer]);
  if (computerUse && integrations?.browser && eligible("browser")) servers.push(["browser", integrations.browser]);
  // Security: a selection matches the name in the call, so with one the agents server is never bridged.
  const agentsServer = integrations?.agents && scope !== undefined ? unbridgedServer(integrations.agents) : integrations?.agents;
  if (agentsServer && eligible("agents")) servers.push(["agents", agentsServer]);
  if (integrations?.composio && eligible("composio")) servers.push(["composio", integrations.composio]);
  if (integrations?.composioOwn && eligible(OWN_APPS_SERVER)) servers.push([OWN_APPS_SERVER, integrations.composioOwn]);
  if (integrations?.data && eligible("data")) servers.push(["data", integrations.data]);
  if (integrations?.email && eligible("email")) servers.push(["email", integrations.email]);
  if (integrations?.icloudcalendar && eligible("icloudcalendar")) servers.push(["icloudcalendar", integrations.icloudcalendar]);
  if (integrations?.device && eligible("device")) servers.push(["device", integrations.device]);
  // A failed mount of an optional built-in is skipped like a configured server's, which the model is told about, so one
  // dead helper can't fail every later turn. (CLI engines already drop them and go on.)
  // Safety: a turn never runs without the agents server, or without a Local VM it was given (any computer but this
  // desktop's own): without the VM's tools the model would do the work some other way, outside the VM. Such a server that
  // can't start, lists no tools, or fails during the turn ends the turn, as every server did before.
  const mustHave = (descriptor: Server) => descriptor === agentsServer || (descriptor === integrations?.localComputer && integrations?.localComputer?.scope !== "local-computer");
  const startupMs = options.startupMs ?? mcpStartupMs();
  const configuredStartupMs = options.startupMs ?? mcpStartupMs(process.env, process.platform, false);
  const agentsMs = options.startupMs ?? agentsStartupMs();
  const hostComputerMs = Math.max(startupMs, options.hostComputerMs ?? hostComputerStartupMs());
  let standIn: { definition: ChatToolDefinition; origin: ToolOrigin; ready?: Promise<unknown[]>; reason?: string } | undefined;
  const builtIns = servers.length;
  const besideBrowser = servers.some(([, descriptor]) => descriptor === integrations?.browser);
  const merged: MergedChatMcpServers[] = [];
  const firstOf = new Map<string, MergedChatMcpServers>();
  for (const [name, server] of Object.entries(integrations?.custom ?? {})) {
    if (!eligible(name)) continue;
    // A selection names each server's tools, so with one every server keeps its own name.
    const key = scope === undefined ? sameRemoteServerKey(server) : undefined;
    const first = key === undefined ? undefined : firstOf.get(key);
    if (first) { first.same.push(name); continue; }
    if (key !== undefined) firstOf.set(key, { server: name, same: [] });
    const remote = remoteMcpSpec(server) !== undefined;
    const apps = appMountFor(name, { integrations });
    if (apps && !remote) observers.set(name, new AppObserver(apps));
    const stdio = mcpStdioServer(server, { nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(remote ? { directory: { name, ...(scope ? { toolScope: scope } : {}) } } : {}), ...(apps && remote ? { apps } : {}) });
    if (!stdio) throw new Error("MCP server configuration is invalid");
    if (remote) searchable.add(name);
    servers.push([name, { command: stdio.command, args: stdio.args ?? [], env: stdio.env ?? {} }]);
  }
  for (const group of firstOf.values()) if (group.same.length) merged.push(group);
  if (servers.length - builtIns > MAX_MCP_SERVERS_TOTAL) throw new Error(`MCP server count exceeds the ${MAX_MCP_SERVERS_TOTAL}-server limit`);
  const clients: ChatMcpTransport[] = [];
  const skipped: SkippedChatMcpServer[] = [];
  const trimmed: TrimmedChatMcpServer[] = [];
  const started = new Map<string, ChatMcpTransport>();
  // By mount index too: a configured server may share a built-in's name, and a failed mount closes only its own client.
  const startedAt: Array<ChatMcpTransport | undefined> = [];
  let closed = false;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    signal.removeEventListener("abort", cancel);
    closing = Promise.allSettled(clients.map((client) => client.close())).then((results) => {
      if (results.some((result) => result.status === "rejected")) throw new ChatToolSessionError("MCP server shutdown could not be confirmed; execution outcome may be uncertain");
    });
    return closing;
  };
  const cancel = () => { void close().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const definitions: ChatToolDefinition[] = [];
  const registered = new Map<string, RegisteredTool>();
  const catalog = new Map<string, RegisteredTool>();
  const directoryNames = new Map<string, string>();
  let directory: ToolDirectory | undefined;
  const budget: ToolBudget = { limit: toolLimit, listed: 0, servers: [] };
  // A tool keeps the name it was first listed under, so a server that joins later never takes it over; the same for the
  // tool search's own tools and the tools it searches.
  const listedAs = new Map<ChatMcpTransport, Map<string, string>>(), searchedAs = new Map<ChatMcpTransport, Map<string, string>>();
  const reserved = new Set<string>(), catalogReserved = new Set<string>(), directoryAs = new Map<string, string>();
  const keepName = (names: Map<ChatMcpTransport, Map<string, string>>, client: ChatMcpTransport, tool: string, name: string) =>
    names.set(client, (names.get(client) ?? new Map<string, string>()).set(tool, name));
  const register = (origin: ToolOrigin, tools: readonly CheckedTool[]) => {
    const staged: Array<{ tool: RegisteredTool; definition: ChatToolDefinition }> = [];
    for (const { tool, schema, check } of tools) {
      const [listed] = schemaProfile ? fitToolList([tool], schemaProfile, (line) => console.warn(`chat-mcp: ${origin.server}: ${line}`)) : [tool];
      if (!object(listed) || !object(listed.inputSchema)) continue;
      const parameters = { ...(check === "full" ? listed.inputSchema : withoutDanglingReferences(listed.inputSchema)) };
      const constraints: Record<string, unknown> = {};
      if (computerUse) {
        for (const key of ["anyOf", "oneOf", "allOf", "not"]) {
          if (key in parameters) { constraints[key] = parameters[key]; delete parameters[key]; }
        }
      }
      const description = (typeof listed.description === "string" ? listed.description : "Configured MCP tool") +
        (Object.keys(constraints).length ? " Additional argument constraints (validated before execution): " + JSON.stringify(constraints) : "");
      const name = listedAs.get(origin.client)?.get(tool.name) ?? uniqueName(chatToolName(origin.server, tool.name), (candidate) => reserved.has(candidate)
        || registered.has(candidate) || candidate === standIn?.definition.function.name || staged.some((entry) => entry.definition.function.name === candidate));
      staged.push({ tool: { ...origin, name: tool.name, schema, readOnly: object(tool.annotations) && tool.annotations.readOnlyHint === true }, definition: { type: "function", function: { name, description, parameters } } });
    }
    if (Buffer.byteLength(JSON.stringify([...definitions, ...staged.map((entry) => entry.definition)])) > CATALOG_BYTES) throw new Error("MCP tool catalog exceeds the 1MB limit");
    for (const { tool, definition } of staged) {
      registered.set(definition.function.name, tool);
      definitions.push(definition);
      keepName(listedAs, tool.client, tool.name, definition.function.name);
      reserved.add(definition.function.name);
    }
    // Unlisted, so a call by an alias in an earlier tool call reaches the agents server, which runs it as its action
    // tool; the server holds it to that tool's full schema.
    if (origin.agents) {
      for (const [alias, { tools: targets }] of Object.entries(AGENTS_TOOL_ALIASES)) {
        const listed = staged.find((entry) => targets.includes(entry.tool.name));
        const name = chatToolName(origin.server, alias);
        if (listed && !registered.has(name)) registered.set(name, { ...listed.tool, name: alias, schema: compileToolSchema({ type: "object" }) });
      }
    }
  };
  const skip = async (server: string, error: unknown, client = started.get(server)) => {
    const reason = error instanceof Error ? error.message : "MCP server failed to start";
    skipped.push({ server, reason });
    console.warn(`chat-mcp: skipping MCP server "${server}" for this turn: ${reason}${client?.startupPhase ? ` (${client.startupPhase})` : ""}`);
    await client?.close();
  };
  const offeredTools: Array<{ origin: ToolOrigin; tools: CheckedTool[] }> = [];
  let configured: Array<{ origin: ToolOrigin; tools: CheckedTool[] }> = [];
  const coreRank = (origin: ToolOrigin, builtIn: boolean) => origin.agents ? 0 : origin.required ? 1 : builtIn && CORE_BUILT_INS.has(origin.server) ? 2 : undefined;
  /** Every server's tools in the model's list, or behind the tool search once they would pass the limit or the context
   * share (planToolMenu): core built-ins first, then what the bot uses. */
  const layout = async (limit: number | null) => {
    definitions.length = 0;
    registered.clear();
    catalog.clear();
    directoryNames.clear();
    directory = undefined;
    trimmed.length = 0;
    Object.assign(budget, { limit, listed: 0, servers: [] });
    const menu = planToolMenu([...offeredTools.map((server) => ({ server, builtIn: true })), ...configured.map((server) => ({ server, builtIn: false }))]
      .map(({ server: { origin, tools }, builtIn }) => ({ name: origin.server, tools: tools.map(({ tool }) => JSON.stringify(tool).length), core: coreRank(origin, builtIn) })),
    { limit: limit === null ? null : Math.max(0, limit - RUNTIME_TOOLS - (standIn ? 1 : 0)), contextWindow: options.contextWindow, pinned: options.pinned, rank: options.rank });
    const searched: Array<{ origin: ToolOrigin; tools: CheckedTool[] }> = [];
    for (const [index, { origin, tools: offered }] of offeredTools.entries()) {
      const tools = offered.slice(0, menu.listed[index]);
      if (!tools.length && offered.length && limit !== null && origin.required && scope === undefined) {
        throw new Error(`The model's ${limit}-tool limit leaves no tools for the ${origin.server === "agents" ? "agents server" : "Local VM"}`);
      }
      if (tools.length < offered.length) {
        trimmed.push({ server: origin.server, listed: tools.length, of: offered.length });
        searched.push({ origin, tools: offered.slice(tools.length) });
      }
      register(origin, tools);
    }
    if (standIn) definitions.push(standIn.definition);
    for (const [index, server] of [...configured].entries()) {
      if (signal.aborted || closed) throw aborted();
      const direct = menu.listed[offeredTools.length + index] === server.tools.length;
      if (!direct) searched.push(server);
      else {
        try { register(server.origin, server.tools); }
        catch (error) { configured = configured.filter((entry) => entry !== server); await skip(server.origin.server, error, server.origin.client); continue; }
      }
      budget.servers.push({ name: server.origin.server, tools: server.tools.length, direct });
    }
    if (searched.length) {
      const entries: CatalogTool[] = [];
      for (const { origin, tools } of searched) {
        for (const { tool, schema } of tools) {
          const name = searchedAs.get(origin.client)?.get(tool.name) ?? uniqueName(chatToolName(origin.server, tool.name), (candidate) => catalogReserved.has(candidate) || catalog.has(candidate));
          keepName(searchedAs, origin.client, tool.name, name);
          catalogReserved.add(name);
          catalog.set(name, { ...origin, name: tool.name, schema });
          entries.push({ ...tool, name });
        }
      }
      directory = new ToolDirectory(entries, { check: (tool, args) => {
        const validate = catalog.get(tool.name)!.schema;
        return validate(args) ? undefined : schemaProblems(validate.errors);
      } });
      for (const tool of directory.listed({ server: DIRECTORY_SERVER, servers: [...new Set(searched.map(({ origin }) => origin.server))] })) {
        const name = directoryAs.get(tool.name as string) ?? uniqueName(chatToolName(DIRECTORY_SERVER, tool.name as string), (candidate) => reserved.has(candidate) || registered.has(candidate) || directoryNames.has(candidate));
        directoryAs.set(tool.name as string, name);
        reserved.add(name);
        directoryNames.set(name, tool.name as string);
        definitions.push({ type: "function", function: { name, description: tool.description as string, parameters: tool.inputSchema as Record<string, unknown> } });
      }
    }
    budget.listed = definitions.length;
  };
  type Mounted = { origin: ToolOrigin; tools: unknown[]; host: HostComputerStart | undefined };
  const outcomes: Array<PromiseSettledResult<Mounted> | undefined> = [];
  const consumed = new Set<number>();
  /** Takes in, in config order, the servers that finished starting since the last call; true when any did. */
  const absorb = async (): Promise<boolean> => {
    let any = false;
    for (const [index, mount] of outcomes.entries()) {
      if (!mount || consumed.has(index)) continue;
      if (signal.aborted || closed) throw aborted();
      consumed.add(index);
      any = true;
      const name = servers[index]![0];
      if (mount.status === "rejected") {
        if (index >= builtIns || (OPTIONAL_BUILT_INS.has(name) && !mustHave(servers[index]![1]))) { await skip(name, mount.reason, startedAt[index]); continue; }
        throw new Error(`MCP server "${name}" didn't start: ${mount.reason instanceof Error ? mount.reason.message : "no reason given"}`);
      }
      const host = mount.value.host;
      if (host?.state === "listed") hostComputerStarted(options.conversation);
      if (host?.state === "pending" || host?.state === "starting") watchHostComputerStart(host.ready, options.conversation, options.notice, () => !closed && !signal.aborted);
      if (host?.state === "starting" || host?.state === "failed") {
        const reason = host.state === "failed" ? host.reason : undefined;
        if (reason !== undefined) {
          const phase = mount.value.origin.client.startupPhase;
          console.warn(`chat-mcp: this computer's tools did not start for this turn: ${reason}${phase ? ` (${phase})` : ""}`);
          options.notice?.(hostComputerNotice(options.conversation, reason));
          await mount.value.origin.client.close().catch(() => {});
        }
        standIn = { definition: hostComputerStandIn(reason), origin: mount.value.origin, ...(host.state === "starting" ? { ready: host.ready } : { reason }) };
        continue;
      }
      if (index < builtIns) {
        offeredTools.push({ origin: mount.value.origin, tools: checkedTools(mount.value.tools, mount.value.origin.server) });
        continue;
      }
      try { configured.push({ origin: mount.value.origin, tools: checkedTools(mount.value.tools, mount.value.origin.server) }); }
      catch (error) { await skip(mount.value.origin.server, error, mount.value.origin.client); }
    }
    return any;
  };
  try {
    if (signal.aborted) throw aborted();
    // Waited for in the background too: what the turn can't run without, the computer and browser a computer-use turn acts
    // through from its first step, and a server sharing its name with another, whose tools' names depend on the order.
    const waited = (index: number) => {
      const [name, descriptor] = servers[index]!;
      return (index < builtIns && (mustHave(descriptor) || !OPTIONAL_BUILT_INS.has(name) || descriptor === integrations?.localComputer || descriptor === integrations?.browser))
        || servers.filter(([other]) => other === name).length > 1 || options.waitFor?.has(name) === true;
    };
    const waitAll = !options.background || !servers.some(([, descriptor]) => descriptor === agentsServer);
    // Configured servers start CONFIGURED_STARTS_AT_ONCE at a time, those the turn waits for first; all are consumed in
    // config order so names and collision suffixes stay stable.
    const slot = startSlots(CONFIGURED_STARTS_AT_ONCE), mounts: Array<Promise<Mounted>> = [];
    const start = async (index: number): Promise<Mounted> => {
      const [name, descriptor] = servers[index]!;
      if (signal.aborted || closed) throw aborted();
      const joinsLater = !waitAll && !waited(index);
      const budgetMs = searchable.has(name) ? REMOTE_MCP_STARTUP_MS : index < builtIns ? (descriptor === agentsServer ? agentsMs : startupMs)
        : Math.max(configuredStartupMs, (joinsLater && startCheckTimeout(descriptor.command)) || 0);
      const direct = index < builtIns ? tryCreateDirectMcpClient(descriptor, chatMcpEnvironment(descriptor.env)) : null;
      const lazyKey = !direct && index < builtIns && LAZY_BUILT_INS.has(name) ? lazyCatalogKey(name, descriptor) : undefined;
      const cachedLazy = lazyKey ? builtInLazyCatalog.get(lazyKey) : undefined;
      const client: ChatMcpTransport = direct
        ?? (cachedLazy && lazyKey
          ? new LazyMcpTransport({
              cachedTools: cachedLazy,
              spawn: () => new ChatMcpClient(descriptor, computerUse, false),
              startupMs: budgetMs,
              observer: observers.get(name),
              onInvalidate: () => builtInLazyCatalog.invalidate(lazyKey),
            })
          : new ChatMcpClient(descriptor, computerUse, index >= builtIns));
      clients.push(client);
      started.set(name, client);
      startedAt[index] = client;
      const computer = descriptor === integrations?.localComputer;
      const keeps = (tool: unknown) => !computer || !object(tool) || typeof tool.name !== "string" || listsComputerTool(tool.name, besideBrowser);
      const include = (tool: unknown) => keeps(tool) && (scope === undefined || (object(tool) && typeof tool.name === "string"
        && ((searchable.has(name) && isDirectoryTool(tool.name)) || allowsTool(scope, { kind: "mcp", server: name, name: tool.name }))));
      const hostComputer = descriptor === integrations?.localComputer && integrations?.localComputer?.scope === "local-computer";
      const host: HostComputerStart | undefined = hostComputer
        ? await startHostComputer(hostComputerKey(descriptor), (record) => client.tools(signal, record, hostComputerMs), include, { quickMs: Math.min(startupMs, HOST_COMPUTER_QUICK_MS), firstMs: startupMs }, signal)
        : undefined;
      const seenForCache: unknown[] | undefined = lazyKey && !cachedLazy ? [] : undefined;
      const recordInclude = seenForCache ? (tool: unknown) => { seenForCache.push(tool); return include(tool); } : include;
      const tools = host ? (host.state === "listed" || host.state === "pending" ? host.tools : []) : await client.tools(signal, recordInclude, budgetMs, observers.get(name));
      if (lazyKey && seenForCache && seenForCache.length) builtInLazyCatalog.set(lazyKey, seenForCache);
      if (!tools.length && scope === undefined && descriptor === integrations?.localComputer && (!host || host.state === "listed")) throw new Error("The Local VM listed no tools");
      // Harness mounts are known by descriptor, never by a name a configured server could claim. A grant
      // hashes the descriptor (no credential kept); machine bridges mint a bearer per turn, so theirs last a turn.
      const launch = createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
      const origin: ToolOrigin = { client, server: name, launch, builtInBrowser: descriptor === integrations?.browser, agents: descriptor === agentsServer,
        hostComputer, required: index < builtIns && mustHave(descriptor), searched: searchable.has(name), ...(host?.state === "pending" ? { ready: host.ready } : {}) };
      return { origin, tools, host };
    };
    for (const first of [true, false]) for (const index of servers.keys()) {
      if (mounts[index] === undefined && (index < builtIns || waitAll || waited(index)) === first) mounts[index] = index < builtIns ? start(index) : slot(() => start(index));
    }
    const settled = mounts.map((mount, index) => mount.then((value) => { outcomes[index] = { status: "fulfilled", value }; },
      (reason: unknown) => { outcomes[index] = { status: "rejected", reason }; }).then(() => options.onSettled?.(servers[index]![0])));
    await Promise.all(settled.filter((_, index) => waitAll || waited(index)));
    const rest = settled.filter((_, index) => !(waitAll || waited(index)));
    if (rest.length && options.graceMs) await settledWithin(Promise.all(rest), options.graceMs, signal);
    await absorb();
    await layout(toolLimit);
    if (signal.aborted || closed) throw aborted();
  } catch (error) { await close(); throw error; }
  const target = (tool: { name: string; searched: boolean }, args: unknown) => tool.searched ? directoryCallTarget(tool.name, args) : tool.name;
  const excludes = (server: string, runs: string | undefined, runArgs: unknown) => scope !== undefined && runs !== undefined
    && !allowsTool(scope, { kind: "mcp", server, name: runs }, runArgs);
  const selectionExcludes = (tool: RegisteredTool, args: unknown) => {
    const inner = object(args) ? args.arguments ?? {} : {};
    // A directory mistake ran nothing and must not end the turn as a failed call.
    const directoryTool = tool.searched && isDirectoryTool(tool.name);
    // Security: should a bridged agents server answer here, use_tool is also judged by the tool it names.
    if (!directoryTool && (excludes(tool.server, tool.name, args ?? {}) || (tool.agents && excludes(tool.server, bridgedCallTarget(tool.name, args), inner)))) return true;
    return tool.searched && excludes(tool.server, target(tool, args), inner);
  };
  const searchedCall = (args: unknown) => {
    const call = directory && object(args) ? directory.call(args) : undefined;
    return call && !("answer" in call) ? { tool: catalog.get(call.name)!, args: call.arguments } : undefined;
  };
  const validate = (name: string, args: unknown) => {
    if (closed || signal.aborted) throw new ChatToolSessionError("MCP session closed");
    if (name === standIn?.definition.function.name) return;
    const listedAs = directoryNames.get(name);
    if (listedAs) {
      const call = listedAs === CALL_TOOL ? searchedCall(args) : undefined;
      if (call && selectionExcludes(call.tool, call.args)) throw new Error("Tool selection excludes this tool");
      if (!object(args)) throw new Error(ARGUMENTS_MISFIT(name, [ARGUMENTS_NOT_OBJECT]));
      return;
    }
    const tool = registered.get(name);
    if (!tool) throw new UnlistedToolError();
    if (selectionExcludes(tool, args)) throw new Error("Tool selection excludes this tool");
    omitBlankDefaults(tool.builtInBrowser, tool.name, args);
    if (!object(args) || (!(tool.searched && isDirectoryTool(tool.name)) && !tool.schema(args))) {
      const problems = object(args) ? schemaProblems(tool.schema.errors) : [ARGUMENTS_NOT_OBJECT];
      throw new Error(readsAddressOnly(tool, args) ? readOpenPageOnly(tool.server) : ARGUMENTS_MISFIT(name, problems));
    }
  };
  const viewOf = (tool: RegisteredTool, args: Record<string, unknown>, title: string): ChatToolCallView => {
    const runs = target(tool, args);
    if (runs === undefined || tool.agents) return { title, input: args, ask: false };
    const grant = !tool.hostComputer ? JSON.stringify([tool.server, tool.launch, runs]) : undefined, permissionTool = `mcp__${tool.server}__${runs}`;
    if (!tool.searched || tool.name !== CALL_TOOL) return { title, permissionTool, input: args, ask: true, ...(grant ? { grant } : {}) };
    return { title: chatToolName(tool.server, runs), permissionTool, input: object(args.arguments) ? args.arguments : {}, ask: true, ...(grant ? { grant } : {}) };
  };
  const view = (name: string, args: Record<string, unknown>): ChatToolCallView => {
    if (name === standIn?.definition.function.name) return { title: name, input: args, ask: false };
    if (directoryNames.has(name)) {
      const call = directoryNames.get(name) === CALL_TOOL ? searchedCall(args) : undefined;
      return call ? viewOf(call.tool, call.args, chatToolName(call.tool.server, call.tool.name)) : { title: name, input: args, ask: false };
    }
    const tool = registered.get(name);
    return tool ? viewOf(tool, args, name) : { title: name, input: args, ask: true };
  };
  const isReadOnly = (name: string, args: Record<string, unknown>): boolean => {
    if (name === standIn?.definition.function.name) return false;
    const listed = directoryNames.get(name);
    if (listed) {
      if (listed === SEARCH_TOOL || listed === DESCRIBE_TOOL) return true;
      const call = searchedCall(args);
      return call?.tool.readOnly === true;
    }
    return registered.get(name)?.readOnly === true;
  };
  const run = async (tool: RegisteredTool, args: Record<string, unknown>, callSignal: AbortSignal): Promise<ChatToolResult> => {
    try {
      const failure = tool.ready && await hostComputerFailure(tool.ready, AbortSignal.any([signal, callSignal]));
      if (failure !== undefined) return { ok: false, text: hostComputerDidNotStart(failure) };
      const result = await tool.client.call("tools/call", { name: tool.name, arguments: args }, AbortSignal.any([signal, callSignal]), callTimeoutMs, true, undefined, tool.readOnly === true);
      if (signal.aborted || callSignal.aborted) throw aborted();
      if (!object(result) || !Array.isArray(result.content) || (result.isError !== undefined && typeof result.isError !== "boolean")) throw new Error("MCP tool returned an invalid result; execution outcome may be uncertain");
      observers.get(tool.server)?.returned({ name: tool.name, arguments: args }, result);
      const parts: string[] = [];
      const images: ChatImagePart[] = [];
      let unsupported = 0;
      for (const item of result.content) {
        if (!object(item) || typeof item.type !== "string" || (item.type === "text" && typeof item.text !== "string")) throw new Error("MCP tool returned invalid content; execution outcome may be uncertain");
        if (item.type === "text") parts.push(item.text as string);
        else if (computerUse && item.type === "image") images.push(chatImage(item));
        else unsupported += 1;
      }
      if (result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
      if (unsupported) parts.unshift(`[${unsupported} unsupported MCP content item(s) omitted. The operation may have taken effect, but its full result cannot be represented; inspect its state before retrying.]`);
      const body = parts.join("\n") || (images.length ? "Screenshot captured." : "(empty result)");
      const hint = tool.builtInBrowser ? loopbackNavigationHint(tool.name, args, body) : "";
      return { text: await savedOrBounded(body, chatToolName(tool.server, tool.name), resultFolder, scrub) + hint, ok: result.isError !== true && unsupported === 0,
        ...(images.length ? { images } : {}) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "MCP transport failed; execution outcome may be uncertain";
      if (tool.readOnly === true && !tool.required && reason === REQUEST_TIMED_OUT && !signal.aborted && !callSignal.aborted) {
        console.warn(`chat-mcp: read-only call on MCP server "${tool.server}" timed out; the server stays for this turn`);
        return { ok: false, text: `${reason} The MCP server "${tool.server}" advertises that tool as read-only, but the call's outcome was not confirmed: check the state it would have changed before trying again.` };
      }
      if (signal.aborted || callSignal.aborted || tool.required) {
        await close();
        throw new ChatToolSessionError(reason);
      }
      // The server answered and said no, so it stays. Any other failure ends that server for this turn, so a call whose
      // outcome is uncertain can't run twice on it, and every other server carries on.
      if (error instanceof McpRequestRefused) return { ok: false, text: `${reason} That was the MCP server "${tool.server}".` };
      console.warn(`chat-mcp: MCP server "${tool.server}" stopped for this turn: ${reason}`);
      await tool.client.close().catch(() => {});
      return { ok: false, text: `${reason} That was the MCP server "${tool.server}". It is stopped for the rest of this turn; your other tools still work.` };
    }
  };
  const answer = (result: DirectoryResult): ChatToolResult => ({ text: boundedText(result.content.map((part) => part.text).join("\n")), ok: result.isError !== true });
  /** Waits for this computer's start, then lists its tools in the stand-in's place, keeping the runtime's own tools. */
  const awaitHostComputer = async (callSignal: AbortSignal): Promise<ChatToolResult> => {
    const waiting = standIn!;
    if (!waiting.ready) return { ok: false, text: hostComputerDidNotStart(waiting.reason!) };
    let tools: unknown[] = [];
    const failure = await hostComputerFailure(waiting.ready.then((listed) => { tools = listed; }), AbortSignal.any([signal, callSignal])).catch(async (error: unknown) => {
      await close().catch(() => {});
      throw new ChatToolSessionError(error instanceof Error ? error.message : "MCP operation cancelled");
    });
    if (failure !== undefined) {
      if (standIn === waiting) {
        Object.assign(waiting, { ready: undefined, reason: failure });
        waiting.definition.function.description = hostComputerStandIn(failure).function.description;
      }
      return { ok: false, text: hostComputerDidNotStart(failure) };
    }
    if (standIn !== waiting) return { ok: true, text: HOST_COMPUTER_READY };
    const runtime = definitions.filter((definition) => !registered.has(definition.function.name) && !directoryNames.has(definition.function.name)
      && definition !== waiting.definition);
    standIn = undefined;
    offeredTools.push({ origin: waiting.origin, tools: checkedTools(tools, waiting.origin.server) });
    await layout(budget.limit);
    definitions.push(...runtime);
    return { ok: true, text: HOST_COMPUTER_READY };
  };
  return {
    definitions, skipped, trimmed, merged, budget, validate, view, isReadOnly, close,
    listedServers: () => [...new Set([...registered.values()].map((tool) => tool.server))],
    async refit(limit) {
      if (closed || signal.aborted) throw new ChatToolSessionError("MCP session closed");
      await layout(limit);
    },
    async join() {
      if (closed || signal.aborted) return undefined;
      const skippedBefore = skipped.length;
      if (!await absorb()) return undefined;
      await layout(budget.limit);
      return skipped.slice(skippedBefore).map(skippedServerNotice);
    },
    async execute(name, args, callSignal) {
      validate(name, args);
      if (callSignal.aborted) { await close(); throw aborted(); }
      if (name === standIn?.definition.function.name) return awaitHostComputer(callSignal);
      const listedAs = directoryNames.get(name);
      if (!listedAs) return run(registered.get(name)!, args, callSignal);
      if (listedAs === SEARCH_TOOL) return answer(await directory!.search(args));
      if (listedAs === DESCRIBE_TOOL) return answer(directory!.describe(args));
      const call = directory!.call(args);
      return "answer" in call ? answer(call.answer) : run(catalog.get(call.name)!, call.arguments, callSignal);
    },
  };
}

/** A chat runtime has no file tools of its own, so on this desktop's own computer its bridge answers them (host-file-tools.ts). */
export function withHostFileTools(integrations: SendTurnInput["integrations"]): SendTurnInput["integrations"] {
  return integrations?.localComputer ? { ...integrations, localComputer: withHostFiles(integrations.localComputer) } : integrations;
}
