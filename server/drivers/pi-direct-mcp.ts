// In-process MCP client for OpenMausBot's own agents and harnessMcp proxies inside Pi's extension process:
// avoids spawning up to six Node/Electron child processes per Pi turn while invoking the exact same capability-checked
// handlers (agentsMcp / harnessMcpRequest) with identical timeouts, aborts, and result conversion.
import { basename } from "node:path";

import { harnessMcpRequest, parseHarnessMcpKind } from "../harness-mcp-request.ts";
import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { withUiExtension } from "../mcp-app-observer.ts";
import { textOnlyToolsFromEnv } from "../mcp-text-only.ts";
import { mcpContentToPiContent, type PiToolContent } from "../mcp-tool-content.ts";
import { toolLimitFromEnv } from "../tool-count-limit.ts";
import { TOOL_SCHEMA_PROFILE_ENV } from "../tool-schema-profile.ts";
import type { Json } from "./agents-client.ts";
import { agentsMcp } from "./agents-mcp.ts";
import { AGENTS_TOOL_TIMEOUT_SECONDS } from "./agents-tool-limit.ts";
import { toolResult } from "../tool-result-receipt.ts";

export interface PiMcpServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  scope?: string;
  directory?: boolean;
  startupMs?: number;
}

export interface PiConvertedMcpResult {
  content: PiToolContent[];
  isError: boolean;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
  resultReceipt?: ReturnType<typeof toolResult>;
}

export interface PiMcpToolSpec {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  _meta?: unknown;
}

/** Shared contract between stdio StdioMcp and in-process DirectPiMcp inside pi-mcp-extension.ts. */
export interface PiMcpClient {
  init(advertiseUi?: boolean): Promise<void>;
  listTools(): Promise<PiMcpToolSpec[]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<PiConvertedMcpResult>;
  dispose(): void;
}

const DEFAULT_STARTUP_MS = 8_000;
const TOOL_TIMEOUT_MS = AGENTS_TOOL_TIMEOUT_SECONDS * 1000;
const MAX_LIST_PAGES = 100;

/** `signal` ends when the call is cancelled, times out or the client is disposed, so a request the handler makes stops with it. */
type RpcHandler = (frame: Json, signal?: AbortSignal) => Promise<unknown | undefined>;

class DirectPiRpcRefused extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** In-process JSON-RPC client for Pi's built-in OpenMausBot proxies (agents + harnessMcp). */
export class DirectPiMcp implements PiMcpClient {
  private readonly handle: RpcHandler;
  private readonly startupMs: number;
  private readonly truncateText: (text: string) => string;
  private nextId = 1;
  private disposed = false;
  /** One per call still running: disposing aborts them all, as ending a stdio server's process ends its requests. */
  private readonly inFlight = new Set<AbortController>();

  constructor(handle: RpcHandler, startupMs: number, truncateText: (text: string) => string) {
    this.handle = handle;
    this.startupMs = startupMs;
    this.truncateText = truncateText;
  }

  private async request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) throw new Error("MCP client disposed");
    if (signal?.aborted) throw new Error("MCP call aborted");
    const id = this.nextId++;
    const controller = new AbortController();
    this.inFlight.add(controller);
    const reply = await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        controller.signal.removeEventListener("abort", onAbort);
        this.inFlight.delete(controller);
        // A call given up on is ended, like the stdio client's notifications/cancelled.
        if (error) { controller.abort(error); reject(error); }
        else resolve(value);
      };
      const onAbort = () => finish(new Error("MCP call aborted"));
      const timer = setTimeout(() => finish(new Error(`MCP ${method} timed out`)), Math.max(1, timeoutMs));
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      controller.signal.addEventListener("abort", onAbort, { once: true });
      void this.handle({ jsonrpc: "2.0", id, method, params } as Json, controller.signal).then(
        (value) => finish(undefined, value),
        (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
    if (!isRecord(reply) || reply.jsonrpc !== "2.0") throw new Error(`MCP ${method}: invalid RPC envelope`);
    if ("error" in reply && isRecord(reply.error)) {
      throw new DirectPiRpcRefused(typeof reply.error.message === "string" ? reply.error.message : `MCP error on ${method}`);
    }
    return reply.result;
  }

  async init(advertiseUi = false): Promise<void> {
    const base = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "openmausbot-pi-mcp", version: "0.1.0" } };
    if (advertiseUi) {
      try {
        await this.request("initialize", withUiExtension(base), this.startupMs);
      } catch (error) {
        if (!(error instanceof DirectPiRpcRefused)) throw error;
        await this.request("initialize", base, this.startupMs);
      }
    } else {
      await this.request("initialize", base, this.startupMs);
    }
    void this.handle({ jsonrpc: "2.0", method: "notifications/initialized", params: {} } as Json).catch(() => {});
  }

  async listTools(): Promise<PiMcpToolSpec[]> {
    const deadline = Date.now() + this.startupMs;
    const tools: PiMcpToolSpec[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("MCP tools/list timed out");
      const result = await this.request("tools/list", cursor ? { cursor } : {}, remaining);
      if (!isRecord(result) || !Array.isArray(result.tools)) return tools;
      tools.push(...(result.tools as PiMcpToolSpec[]));
      const next = result.nextCursor;
      if (typeof next !== "string" || !next || seen.has(next)) return tools;
      seen.add(next);
      cursor = next;
    }
    return tools;
  }

  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<PiConvertedMcpResult> {
    const raw = await this.request("tools/call", { name, arguments: args ?? {} }, TOOL_TIMEOUT_MS, signal);
    const res = isRecord(raw) ? raw : {};
    const converted = mcpContentToPiContent(res.content).map((part) => (part.type === "text" ? { ...part, text: this.truncateText(part.text) } : part));
    return {
      content: converted.length ? converted : [{ type: "text", text: "" }],
      isError: res.isError === true,
      resultReceipt: toolResult(res),
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
      ...(isRecord(res._meta) ? { _meta: res._meta } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.inFlight) controller.abort(new Error("MCP client disposed"));
    this.inFlight.clear();
  }
}

const AGENTS_PROXY_FILE = /^agents-proxy\.(?:ts|js|mjs)$/u;
const HARNESS_PROXY_FILE = /^harness-mcp-proxy\.(?:ts|js|mjs)$/u;

/** Returns an in-process DirectPiMcp client for OpenMausBot's own agents and harnessMcp built-in proxies, or null for
 * custom servers, localComputer, composio, or test fixtures so Pi falls back to StdioMcp. */
export function tryCreateDirectPiMcp(
  def: PiMcpServerSpec,
  truncateText: (text: string) => string,
): DirectPiMcp | null {
  if (def.scope === "custom" || def.scope === "local-computer") return null;
  const args = def.args ?? [];
  const env: NodeJS.ProcessEnv = { ...process.env, ...def.env };
  if (!env.OMB_HARNESS_URL) return null;
  const startupMs = typeof def.startupMs === "number" && Number.isFinite(def.startupMs) && def.startupMs > 0 ? def.startupMs : DEFAULT_STARTUP_MS;

  if (args.length === 1 && AGENTS_PROXY_FILE.test(basename(args[0]!))) {
    return new DirectPiMcp(agentsMcp(env), startupMs, truncateText);
  }
  if (args.length === 2 && HARNESS_PROXY_FILE.test(basename(args[0]!))) {
    const kind = parseHarnessMcpKind(args[1]);
    if (!kind) return null;
    const connection = {
      url: env.OMB_HARNESS_URL,
      token: env[harnessMcpTokenEnv(kind)] ?? "",
      kind,
      toolLimit: toolLimitFromEnv(env),
      schemaProfile: env[TOOL_SCHEMA_PROFILE_ENV],
      textOnly: textOnlyToolsFromEnv(env),
    };
    return new DirectPiMcp((frame, signal) => harnessMcpRequest(frame, connection, signal), startupMs, truncateText);
  }
  return null;
}
