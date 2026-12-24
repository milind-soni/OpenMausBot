// In-process MCP transport for OpenMausBot's own built-in proxies (agents and harnessMcp) in the Chat Completions
// runtime: avoids spawning and tearing down up to six Node/Electron child processes per turn while invoking the exact
// same capability-authenticated request handlers (agentsMcp / harnessMcpRequest) with identical timeout, abort and
// schema-validation semantics.
import { harnessMcpRequest, parseHarnessMcpKind } from "../harness-mcp-request.ts";
import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { AppObserver, modelVisible, withUiExtension } from "../mcp-app-observer.ts";
import { textOnlyToolsFromEnv } from "../mcp-text-only.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { toolLimitFromEnv } from "../tool-count-limit.ts";
import { TOOL_SCHEMA_PROFILE_ENV } from "../tool-schema-profile.ts";
import type { Json } from "./agents-client.ts";
import { agentsMcp } from "./agents-mcp.ts";

export interface DirectMcpServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Shared transport contract between stdio ChatMcpClient and InProcessMcpClient. */
export interface ChatMcpTransport {
  startupPhase?: string;
  tools(signal: AbortSignal, include?: (tool: unknown) => boolean, startupMs?: number, observer?: AppObserver): Promise<unknown[]>;
  call(method: string, params: unknown, signal: AbortSignal, timeout: number, keepOnRefusal?: boolean, startupMs?: number, keepOnTimeout?: boolean): Promise<unknown>;
  close(): Promise<void>;
}

export class DirectMcpRequestRefused extends Error {}

const DEFAULT_STARTUP_MS = 8_000;
const STARTUP_TIMED_OUT = "MCP startup timed out";
const REQUEST_TIMED_OUT = "MCP request timed out; execution outcome may be uncertain";
const SERVER_TOOLS_MAX = 2_000;
const MAX_PAGES = 100;

/** `signal` ends when the call is cancelled or the client closes, so a request the handler makes stops with it. */
type RpcHandler = (frame: Json, signal?: AbortSignal) => Promise<unknown | undefined>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function aborted(): Error {
  return new Error("MCP operation cancelled");
}

function refusalText(method: string | undefined, error: unknown): string {
  const code = object(error) && typeof error.code === "number" && Number.isFinite(error.code) ? error.code : "?";
  return `MCP request failed; inspect the configured integration (method ${method ?? "?"}, JSON-RPC code ${code})`;
}

/** In-process JSON-RPC transport backed by a pure handler (agentsMcp or harnessMcpRequest). */
export class InProcessMcpClient implements ChatMcpTransport {
  private readonly handle: RpcHandler;
  private nextId = 1;
  private closed = false;
  /** One per call still running: closing aborts them all, as ending a stdio server's process ends its requests. */
  private readonly inFlight = new Set<AbortController>();
  startupPhase?: string;

  constructor(handle: RpcHandler) {
    this.handle = handle;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.inFlight) controller.abort(aborted());
    this.inFlight.clear();
  }

  async call(
    method: string,
    params: unknown,
    signal: AbortSignal,
    timeout: number,
    keepOnRefusal = false,
    startupMs?: number,
    keepOnTimeout = false,
  ): Promise<unknown> {
    const id = this.nextId++;
    const started = performance.now();
    const timedOut = startupMs === undefined ? REQUEST_TIMED_OUT : STARTUP_TIMED_OUT;
    let matched = false;
    // In `inFlight` until the handler settles: a timeout that closes the client, or a later close, still ends the request.
    const controller = new AbortController();
    try {
      if (signal.aborted) throw aborted();
      if (this.closed) throw new Error("MCP session closed");
      if (timeout <= 0) throw new Error(timedOut);
      this.inFlight.add(controller);
      const reply = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error, value?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          controller.signal.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve(value);
        };
        const onAbort = () => { controller.abort(aborted()); finish(aborted()); };
        const timer = setTimeout(() => finish(new Error(timedOut)), timeout);
        timer.unref();
        signal.addEventListener("abort", onAbort, { once: true });
        controller.signal.addEventListener("abort", onAbort, { once: true });
        void this.handle({ jsonrpc: "2.0", id, method, params } as Json, controller.signal).then(
          (value) => finish(undefined, value),
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
        ).finally(() => this.inFlight.delete(controller));
      });
      if (!object(reply) || reply.jsonrpc !== "2.0") throw new Error("MCP server returned an invalid RPC envelope");
      matched = true;
      if ("error" in reply) throw new DirectMcpRequestRefused(refusalText(method, reply.error));
      if (!("result" in reply)) throw new Error("MCP response has no result");
      return reply.result;
    } catch (error) {
      if (keepOnRefusal && error instanceof DirectMcpRequestRefused) throw error;
      const elapsed = Math.round(performance.now() - started);
      if (!(keepOnTimeout && error instanceof Error && error.message === REQUEST_TIMED_OUT)) {
        await this.close().catch(() => {});
      }
      if (startupMs === undefined || !(error instanceof Error)) throw error;
      this.startupPhase = `${method} request ${id}, startup budget ${startupMs}ms, request budget ${timeout}ms, in-process, ` +
        `matching response ${matched ? "received" : "absent"}, request elapsed ${elapsed}ms`;
      throw error;
    }
  }

  async tools(
    signal: AbortSignal,
    include: (tool: unknown) => boolean = () => true,
    startupMs = DEFAULT_STARTUP_MS,
    observer?: AppObserver,
  ): Promise<unknown[]> {
    const deadline = performance.now() + startupMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const handshake = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "openmausbot-chat", version: "1" } };
    let initialized: unknown;
    if (observer?.mount.extension) {
      try { initialized = await this.call("initialize", withUiExtension(handshake), signal, remaining(), true, startupMs); }
      catch (error) {
        if (!(error instanceof DirectMcpRequestRefused)) throw error;
        initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
      }
    } else {
      initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
    }
    if (!object(initialized)) throw new Error("MCP initialization returned an invalid result");
    observer?.initialized(initialized);
    if (signal.aborted) throw aborted();
    void this.handle({ jsonrpc: "2.0", method: "notifications/initialized" } as Json).catch(() => {});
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
      if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor)) {
        throw new Error("MCP tools/list returned an invalid pagination cursor");
      }
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error("MCP tools/list exceeded the pagination limit");
  }
}

/** Returns an in-process client for OpenMausBot's own built-in agents and harnessMcp proxies, or null for any external
 * command, custom server, or test fixture so callers fall back to stdio ChatMcpClient. */
export function tryCreateDirectMcpClient(
  descriptor: DirectMcpServerSpec,
  env: NodeJS.ProcessEnv,
): InProcessMcpClient | null {
  if (descriptor.command !== process.execPath) return null;
  if (descriptor.args.length === 1 && descriptor.args[0] === SPAWNED_PROXIES.agents) {
    return new InProcessMcpClient(agentsMcp(env));
  }
  if (descriptor.args.length === 2 && descriptor.args[0] === SPAWNED_PROXIES.harnessMcp) {
    const kind = parseHarnessMcpKind(descriptor.args[1]);
    if (!kind) return null;
    const connection = {
      url: env.OMB_HARNESS_URL ?? "",
      token: env[harnessMcpTokenEnv(kind)] ?? "",
      kind,
      toolLimit: toolLimitFromEnv(env),
      schemaProfile: env[TOOL_SCHEMA_PROFILE_ENV],
      textOnly: textOnlyToolsFromEnv(env),
    };
    return new InProcessMcpClient((frame, signal) => harnessMcpRequest(frame, connection, signal));
  }
  return null;
}
