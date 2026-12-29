// This client never logs a header value.
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

import type { RemoteMcpSpec } from "./contracts.ts";
import { McpHttpError, McpRpcError, parseSupportedVersions, readHttpErrorDetail } from "./mcp-errors.ts";
import {
  applyModernHeaders,
  bestLegacyVersion,
  buildModernInitializedResult,
  discoveryFallbackFor,
  encodeMcpHeaderValue,
  filterModernToolsList,
  isHeaderMismatch,
  isProtocolVersion,
  LEGACY_PROTOCOL_VERSION,
  mcpNameFor,
  MODERN_PROTOCOL_VERSION,
  SERVER_INFO_META,
  toolHeaderValues,
  validateModernResult,
  withModernParams,
  type RequestHeadersProfile,
  type ToolHeaderField,
} from "./mcp-headers.ts";

export { McpHttpError, McpRpcError } from "./mcp-errors.ts";
export type { McpHttpFailure } from "./mcp-errors.ts";

/** Protocol-defined reads, the only requests safe to repeat after a lost session. A tool call is never in this
 * set, whatever its name or description says: only the caller knows whether a tool changes anything. */
const REPEATABLE_READ_METHODS = new Set([
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "ping",
  "server/discover",
]);

/** Raised when a request that may already have run (not a protocol read) gets HTTP 404 for its session. A new
 * session is opened for later calls, but this request is not repeated. `recoveryError` keeps a failed reopen's
 * error (for example HTTP 401) so the proxy can tell the person to sign in again. */
export class McpSessionExpiredError extends McpHttpError {
  readonly reconnected: boolean;
  readonly recoveryError: McpHttpError | undefined;

  constructor(reconnected: boolean, recoveryError?: McpHttpError) {
    super("status", reconnected
      ? "MCP session expired (HTTP 404). The request may have run and was not retried; the session was reopened for the next call."
      : "MCP session expired (HTTP 404). The request may have run and was not retried; reopening the session failed.", 404);
    this.name = "McpSessionExpiredError";
    this.reconnected = reconnected;
    this.recoveryError = recoveryError;
  }
}

/** What a bot hears when a server's address does not answer (mcp-failure.ts knows it). */
export const SERVER_UNREACHED = "Could not reach this MCP server. Check its URL and that it is online.";

/** Whop's official server lists 425 tools in 1.2 MB of JSON (one tool ~51 KB), so a 1 MB cap refused it. */
export const MAX_REMOTE_MCP_BYTES = 32 * 1024 * 1024;

export const REMOTE_MCP_STARTUP_MS = 30_000;

/** Only this name reaches argv, never the address or a header value. */
export const REMOTE_MCP_CONFIG_ENV = /^OMB_REMOTE_MCP_CONFIG_[a-f0-9]{64}$/;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate private proxy configuration without including secrets in errors. */
export function remoteMcpSpec(value: unknown): RemoteMcpSpec | undefined {
  if (!isRecord(value) || (value.type !== "http" && value.type !== "sse") || typeof value.url !== "string") return;
  try {
    const url = new URL(value.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return;
    const headers = value.headers ?? {};
    if (!isRecord(headers) || !Object.values(headers).every((header) => typeof header === "string")) return;
    new Headers(headers as Record<string, string>);
    return { type: value.type, url: value.url, headers: headers as Record<string, string> };
  } catch { return; }
}

/** Two URL servers are the same when they share the address and every header, the sign-in among them. */
export function sameRemoteServerKey(server: unknown): string | undefined {
  const remote = remoteMcpSpec(server);
  if (!remote) return undefined;
  const headers = Object.entries(remote.headers).map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0);
  return JSON.stringify([new URL(remote.url).href, headers]);
}

function unwrap(message: JsonRpcMessage): unknown {
  if (message.error !== undefined) {
    const error = isRecord(message.error) ? message.error : undefined;
    const detail = typeof error?.message === "string" ? error.message : "request failed";
    const code = error && Number.isSafeInteger(error.code) ? error.code as number : undefined;
    const supported = error && isRecord(error.data) ? parseSupportedVersions(error.data.supported) : [];
    throw new McpRpcError(code, detail, supported.length ? supported : undefined);
  }
  return message.result;
}

function isResponse(message: JsonRpcMessage): boolean {
  return message.method === undefined && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"));
}

function parseMessage(text: string): JsonRpcMessage | JsonRpcMessage[] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter(isRecord) as JsonRpcMessage[];
    return isRecord(parsed) ? (parsed as JsonRpcMessage) : null;
  } catch {
    return null;
  }
}

interface SseEvent {
  event: string;
  data: string;
}

function parseSseBlock(block: string): SseEvent | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length ? { event: event || "message", data: data.join("\n") } : null;
}

async function readSse(
  response: Response,
  signal: AbortSignal,
  onEvent: (event: SseEvent) => "stop" | undefined,
  maxBytes = MAX_REMOTE_MCP_BYTES,
  options: {
    /** One POST's reply may end without a closing blank line. */
    lastEventAtEnd?: boolean;
    /** Bound each normalized UTF-8 event, including its blank line, on a shared connection. */
    perEventLimit?: boolean;
  } = {},
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new McpHttpError("protocol", "empty event stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let afterCr = false;
  let bytes = 0;
  const onAbort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        const last = options.lastEventAtEnd ? parseSseBlock(buffer + decoder.decode()) : null;
        if (last) onEvent(last);
        return;
      }
      if (!options.perEventLimit) {
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new McpHttpError("protocol", "event stream too large");
      }
      const chunk = decoder.decode(value, { stream: true });
      if (chunk) {
        const start = afterCr && chunk.startsWith("\n") ? 1 : 0;
        afterCr = chunk.endsWith("\r");
        const normalized = chunk.slice(start).replace(/\r\n?/g, "\n");
        buffer += normalized;
        if (options.perEventLimit) bytes += Buffer.byteLength(normalized);
      }
      let separator: number;
      while ((separator = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        if (options.perEventLimit) {
          const eventBytes = Buffer.byteLength(block) + 2;
          if (eventBytes > maxBytes) throw new McpHttpError("protocol", "event stream too large");
          bytes -= eventBytes;
        }
        const event = parseSseBlock(block);
        if (event && onEvent(event) === "stop") {
          return;
        }
      }
      if (options.perEventLimit && bytes > maxBytes) throw new McpHttpError("protocol", "event stream too large");
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readBounded(response: Response, maxBytes = MAX_REMOTE_MCP_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new McpHttpError("protocol", "response too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function drain(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

function waitUnlessAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new McpHttpError("network", "aborted"));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new McpHttpError("network", "aborted"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

interface WireState {
  sessionId: string | null;
  protocolVersion: string | null;
}

/** Every request this client sends carries the server's configured headers, so a redirect is never followed: the
 * headers would go to whatever address the server names. A 3xx answer is read as a plain HTTP status. */
export class RemoteMcpClient {
  private readonly target: RemoteMcpSpec;
  private readonly fetchImpl: typeof fetch;
  private readonly maxBytes: number;
  private readonly onNotification: ((message: JsonRpcMessage) => void) | undefined;
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private era: "legacy" | "modern" = "legacy";
  private clientInfo = { name: "OpenMausBot", version: "1" };
  private clientCapabilities: Record<string, unknown> = {};
  private readonly toolHeaders = new Map<string, ToolHeaderField[]>();
  private sessionEpoch = 0;
  private nextId = 1;
  private closed = false;
  private reopen: ((signal: AbortSignal) => Promise<void>) | null = null;
  private reopening: Promise<void> | null = null;
  private readonly recoveryAbort = new AbortController();
  private readonly pending = new Map<number, Pending>();
  private sseEndpoint: Promise<string> | null = null;
  private sseFailure: Error | undefined;
  private readonly sseAbort = new AbortController();

  constructor(target: RemoteMcpSpec, options: { fetch?: typeof fetch; maxBytes?: number; onNotification?: (message: JsonRpcMessage) => void } = {}) {
    this.target = target;
    this.fetchImpl = options.fetch ?? fetch;
    this.maxBytes = options.maxBytes ?? MAX_REMOTE_MCP_BYTES;
    this.onNotification = options.onNotification;
  }

  extensions: "ok" | "refused" | undefined;

  async initialize(clientName: string, signal: AbortSignal, options: { extensions?: Record<string, unknown> } = {}): Promise<unknown> {
    if (this.target.type === "http") {
      const negotiated = await this.negotiateModern(clientName, signal, options);
      if (negotiated.kind === "modern") {
        this.reopen = null;
        return negotiated.result;
      }
      const result = await this.handshakeLegacy(clientName, signal, options, negotiated.version);
      this.reopen = (nextSignal) => this.handshakeLegacy(clientName, nextSignal, options, negotiated.version).then(() => undefined);
      return result;
    }
    const result = await this.handshakeLegacy(clientName, signal, options, LEGACY_PROTOCOL_VERSION);
    this.reopen = (nextSignal) => this.handshakeLegacy(clientName, nextSignal, options, LEGACY_PROTOCOL_VERSION).then(() => undefined);
    return result;
  }

  /** A discovery exchange opens the session on a later revision than `initialize` may negotiate, and the
   * Streamable HTTP rules refuse a request whose `MCP-Protocol-Version` header disagrees with its `_meta`. */
  adoptDiscoveryVersion(version: string): void {
    if (!isProtocolVersion(version) || this.era === "modern" || (this.protocolVersion !== null && this.protocolVersion >= version)) return;
    this.protocolVersion = version;
  }

  async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    const modernVersion = this.era === "modern" && this.target.type === "http" && this.protocolVersion ? this.protocolVersion : undefined;
    if (modernVersion !== undefined) {
      if (method === "tools/call") {
        const before = this.toolHeaderSignature(params);
        try {
          return await this.performModernRequest(method, params, signal, modernVersion);
        } catch (error) {
          if (!isHeaderMismatch(error) || signal.aborted) throw error;
          const previous = new Map(this.toolHeaders);
          try {
            await this.refreshToolHeaders(signal);
          } catch (refreshError) {
            this.toolHeaders.clear();
            for (const [name, fields] of previous) this.toolHeaders.set(name, fields);
            if (signal.aborted) throw refreshError;
            throw error;
          }
          if (signal.aborted || this.toolHeaderSignature(params) === before) throw error;
          return this.performModernRequest(method, params, signal, modernVersion);
        }
      }
      const result = await this.performModernRequest(method, params, signal, modernVersion);
      return method === "tools/list" ? filterModernToolsList(result, params, this.toolHeaders) : result;
    }
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    if (signal.aborted) throw new McpHttpError("network", "aborted");
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    const onAbort = () => {
      void this.notify("notifications/cancelled", { requestId: id, reason: "Request cancelled" }, AbortSignal.timeout(2_000)).catch(() => {});
    };
    if (method !== "initialize") signal.addEventListener("abort", onAbort, { once: true });
    try {
      let sessionSent: string | null = null;
      let epochSent = 0;
      const attempt = async (): Promise<unknown> => {
        if (this.target.type === "http" && method !== "initialize" && this.reopening) {
          await waitUnlessAborted(this.reopening, signal);
        }
        if (this.closed) throw new McpHttpError("protocol", "client closed");
        if (signal.aborted) throw new McpHttpError("network", "aborted");
        if (this.target.type === "sse") {
          sessionSent = null;
          return await this.sseRequest(id, frame, signal);
        }
        sessionSent = this.sessionId;
        epochSent = this.sessionEpoch;
        const outcome = await this.streamableCall(id, frame, signal, this.wireState());
        this.acceptSessionHeader(outcome.sessionId, epochSent);
        // A successful discovery replaces recovery with discovery replay even when an earlier session existed,
        // and also when discovery itself succeeds on a read resend. Only protocol reads may open a session this way.
        if (this.target.type === "http" && (method === "server/discover"
          || (sessionSent === null && outcome.sessionId !== null && REPEATABLE_READ_METHODS.has(method) && method !== "ping"))) {
          this.reopen = (nextSignal) => this.replayRequest(method, params, nextSignal);
        }
        return outcome.result;
      };
      try {
        return await attempt();
      } catch (error) {
        // An HTTP 404 with a session id can come from the server, a tool handler or an intermediary, so it does
        // not prove the request never ran. Reopen for later calls, but repeat only protocol-defined reads; a tool
        // call (or any other method) gets an error instead. Network failures and 5xx are never retried either.
        if (this.target.type !== "http" || sessionSent === null || method === "initialize" || this.closed || signal.aborted) throw error;
        if (!(error instanceof McpHttpError) || error.kind !== "status" || error.status !== 404) throw error;
        if (!REPEATABLE_READ_METHODS.has(method)) {
          let reconnected = false;
          let recoveryError: McpHttpError | undefined;
          try {
            await this.reopenSession(epochSent, signal);
            reconnected = this.sessionEpoch !== epochSent;
          } catch (failure) {
            if (signal.aborted) throw failure;
            recoveryError = failure instanceof McpHttpError ? failure : undefined;
          }
          if (this.closed) throw new McpHttpError("protocol", "client closed");
          throw new McpSessionExpiredError(reconnected, recoveryError);
        }
        await this.reopenSession(epochSent, signal);
        if (this.closed) throw new McpHttpError("protocol", "client closed");
        if (this.sessionEpoch === epochSent) throw error;
        return await attempt();
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private wireState(): WireState {
    return { sessionId: this.sessionId, protocolVersion: this.protocolVersion };
  }

  /** A normal response may introduce or renew the session only while its dispatch generation is still current.
   * A late response from before a recovery must not replace the newer session. */
  private acceptSessionHeader(sessionId: string | null, requestEpoch: number): void {
    if (!sessionId || sessionId === this.sessionId || requestEpoch !== this.sessionEpoch) return;
    this.sessionId = sessionId;
    this.sessionEpoch += 1;
  }

  /** Replays a safe session-opening request (discovery or a read, never a tool call) with no old session header. */
  private async replayRequest(method: string, params: unknown, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    if (!REPEATABLE_READ_METHODS.has(method) || method === "ping") throw new McpHttpError("protocol", "method cannot open a session");
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    const outcome = await this.streamableCall(id, frame, signal, { sessionId: null, protocolVersion: this.protocolVersion });
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    if (outcome.sessionId) {
      this.sessionId = outcome.sessionId;
      this.sessionEpoch += 1;
    }
  }

  /** `expired`: the generation that got the 404. Its session id says less: a server may give the new session the same one. */
  private async reopenSession(expired: number, signal: AbortSignal): Promise<void> {
    if (!this.reopening && this.sessionEpoch !== expired) return;
    if (!this.reopening) {
      if (!this.reopen || this.closed) return;
      const reopen = this.reopen;
      const recoverySignal = AbortSignal.any([this.recoveryAbort.signal, AbortSignal.timeout(30_000)]);
      const attempt = reopen(recoverySignal).finally(() => { this.reopening = null; });
      this.reopening = attempt;
      void attempt.catch(() => {});
    }
    await waitUnlessAborted(this.reopening, signal);
  }

  async notify(method: string, params: unknown, signal: AbortSignal): Promise<void> {
    await this.postNotification(method, params, signal, this.wireState());
  }

  private async postNotification(method: string, params: unknown, signal: AbortSignal, wire: WireState): Promise<void> {
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    const frame = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
    if (this.target.type === "sse") {
      await this.ssePost(frame, signal, wire);
      return;
    }
    const modern = this.era === "modern";
    if (modern && (method === "notifications/initialized" || method === "notifications/cancelled")) return;
    const { response } = await this.post(this.target.url, frame, signal, wire, modern
      ? { modernVersion: this.protocolVersion ?? MODERN_PROTOCOL_VERSION }
      : undefined);
    drain(response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sseAbort.abort();
    this.recoveryAbort.abort();
    for (const entry of this.pending.values()) entry.reject(new McpHttpError("network", "client closed"));
    this.pending.clear();
    // Streamable HTTP: end the session. Many servers answer 405 here.
    if (this.sessionId && this.target.type !== "sse" && this.era !== "modern") {
      try {
        const headers = this.headers();
        const response = await this.fetchImpl(this.target.url, { method: "DELETE", headers, signal: AbortSignal.timeout(2_000), redirect: "manual" });
        drain(response);
      } catch {
      }
    }
  }

  private async negotiateModern(
    clientName: string,
    signal: AbortSignal,
    options: { extensions?: Record<string, unknown> },
  ): Promise<{ kind: "modern"; result: Record<string, unknown> } | { kind: "legacy"; version: string }> {
    const extensions = options.extensions && Object.keys(options.extensions).length ? options.extensions : undefined;
    this.clientInfo = { name: clientName, version: "1" };
    this.clientCapabilities = extensions ? { extensions } : {};
    let result: unknown;
    try {
      result = await this.performModernRequest("server/discover", {}, signal, MODERN_PROTOCOL_VERSION, false);
    } catch (error) {
      const fallback = discoveryFallbackFor(error, signal.aborted, this.closed);
      if (fallback) return fallback;
      throw error;
    }
    if (!isRecord(result)) return { kind: "legacy", version: LEGACY_PROTOCOL_VERSION };
    if (result.resultType !== undefined && result.resultType !== "complete") validateModernResult(result);
    const supported = Array.isArray(result.supportedVersions) ? parseSupportedVersions(result.supportedVersions) : undefined;
    if (supported) {
      if (supported.includes(MODERN_PROTOCOL_VERSION)) return this.openModern(result, extensions);
      const legacy = bestLegacyVersion(supported);
      if (legacy) return { kind: "legacy", version: legacy };
      throw new McpHttpError("protocol", supported.length ? `Unsupported protocol version (supported: ${supported.join(", ")})` : "Unsupported protocol version");
    }
    if (!Object.hasOwn(result, "protocolVersion")
      && (isRecord(result.capabilities) || isRecord(result.serverInfo)
        || (isRecord(result._meta) && isRecord(result._meta[SERVER_INFO_META])))) {
      return this.openModern(result, extensions);
    }
    return { kind: "legacy", version: LEGACY_PROTOCOL_VERSION };
  }

  private openModern(
    result: Record<string, unknown>,
    extensions: Record<string, unknown> | undefined,
  ): { kind: "modern"; result: Record<string, unknown> } {
    this.era = "modern";
    this.protocolVersion = MODERN_PROTOCOL_VERSION;
    this.sessionId = null;
    if (extensions) this.extensions = "ok";
    return { kind: "modern", result: buildModernInitializedResult(result) };
  }

  /** A handshake keeps its candidate session and negotiated state private until `notifications/initialized`
   * succeeds. A failure at any step (including that notification) leaves the committed state untouched, so the
   * next call cannot use a session that never became ready. */
  private async handshakeLegacy(
    clientName: string,
    signal: AbortSignal,
    options: { extensions?: Record<string, unknown> },
    offeredVersion: string,
  ): Promise<unknown> {
    let version = isProtocolVersion(offeredVersion) ? offeredVersion : LEGACY_PROTOCOL_VERSION;
    let useExtensions = Boolean(options.extensions && Object.keys(options.extensions).length);
    const tried = new Set<string>([version]);
    const previousExtensions = this.extensions;
    let result: unknown;
    let candidateSession: string | null = null;
    let settled = false;
    try {
      for (let attempt = 0; attempt < 4 && !settled; attempt += 1) {
        if (this.closed) throw new McpHttpError("protocol", "client closed");
        if (signal.aborted) throw new McpHttpError("network", "aborted");
        const params = {
          protocolVersion: version,
          capabilities: useExtensions ? { extensions: options.extensions } : {},
          clientInfo: { name: clientName, version: "1" },
        };
        try {
          const id = this.nextId++;
          const frame = { jsonrpc: "2.0", id, method: "initialize", params };
          if (this.target.type === "sse") {
            result = await this.sseRequest(id, frame, signal);
            candidateSession = null;
          } else {
            const outcome = await this.streamableCall(id, frame, signal, { sessionId: null, protocolVersion: null });
            result = outcome.result;
            candidateSession = outcome.sessionId;
          }
          if (useExtensions) this.extensions = "ok";
          settled = true;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof McpHttpError) {
            const supported = parseSupportedVersions(error.supportedVersions);
            if (error.rpcCode === -32022 || (supported.length > 0 && (error.rpcCode === -32602 || error.rpcCode === undefined))) {
              const next = bestLegacyVersion(supported, tried);
              if (!next) {
                if (error.rpcCode === -32022) throw error;
              } else {
                version = next;
                tried.add(next);
                candidateSession = null;
                continue;
              }
            }
          }
          if (useExtensions && (error instanceof McpRpcError || (error instanceof McpHttpError && error.status === 400))) {
            candidateSession = null;
            useExtensions = false;
            this.extensions = "refused";
            continue;
          }
          throw error;
        }
      }
      if (!settled) throw new McpHttpError("protocol", "MCP initialize failed");
      // The session speaks the offered revision only: a server echoing a newer one must not put it on the wire.
      let candidateVersion: string | null = null;
      if (isRecord(result) && isProtocolVersion(result.protocolVersion)) {
        candidateVersion = result.protocolVersion <= version ? result.protocolVersion : version;
      }
      await this.postNotification("notifications/initialized", undefined, signal, { sessionId: candidateSession, protocolVersion: candidateVersion });
      if (this.closed) throw new McpHttpError("protocol", "client closed");
      this.sessionId = candidateSession;
      this.protocolVersion = candidateVersion;
      this.sessionEpoch += 1;
      return result;
    } catch (error) {
      this.extensions = previousExtensions;
      throw error;
    }
  }

  private async performModernRequest(
    method: string,
    params: unknown,
    signal: AbortSignal,
    modernVersion: string,
    validate = true,
  ): Promise<unknown> {
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    if (signal.aborted) throw new McpHttpError("network", "aborted");
    const modern = withModernParams(params, modernVersion, this.clientInfo, this.clientCapabilities);
    const name = mcpNameFor(method, modern.params);
    const paramHeaders = method === "tools/call" ? this.toolCallHeaders(modern.params) : undefined;
    const profile: RequestHeadersProfile = {
      modernVersion: modern.version,
      method,
      ...(name === undefined ? {} : { name: encodeMcpHeaderValue(name) }),
      ...(paramHeaders ? { paramHeaders } : {}),
    };
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, params: modern.params };
    const { result } = await this.streamableCall(id, frame, signal, { sessionId: null, protocolVersion: null }, profile);
    return validate ? validateModernResult(result) : result;
  }

  private toolCallHeaders(params: Record<string, unknown>): Array<[string, string]> | undefined {
    if (typeof params.name !== "string") return undefined;
    const fields = this.toolHeaders.get(params.name);
    if (!fields?.length) return undefined;
    return toolHeaderValues(fields, params.arguments ?? {});
  }

  private toolHeaderSignature(params: unknown): string {
    if (!isRecord(params) || typeof params.name !== "string") return "[]";
    const fields = this.toolHeaders.get(params.name);
    if (!fields?.length) return "[]";
    try {
      return JSON.stringify(toolHeaderValues(fields, params.arguments ?? {}));
    } catch {
      return "invalid";
    }
  }

  private async refreshToolHeaders(signal: AbortSignal): Promise<void> {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const result = await this.request("tools/list", cursor === undefined ? {} : { cursor }, signal);
      if (!isRecord(result)) return;
      const next = result.nextCursor;
      if (typeof next !== "string" || !next || cursors.has(next)) return;
      cursors.add(next);
      cursor = next;
    }
  }

  private headers(wire: WireState = this.wireState(), profile?: RequestHeadersProfile): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(this.target.headers)) headers.set(name, value);
    headers.set("accept", "application/json, text/event-stream");
    if (profile) return applyModernHeaders(headers, profile);
    if (wire.sessionId) headers.set("mcp-session-id", wire.sessionId);
    if (wire.protocolVersion) headers.set("mcp-protocol-version", wire.protocolVersion);
    return headers;
  }

  /** Sends one POST with the given committed or candidate wire state. The response's session header is returned,
   * never assigned here: each caller commits it only after its full flow succeeds and its generation is current. */
  private async post(url: string, frame: unknown, signal: AbortSignal, wire: WireState = this.wireState(), profile?: RequestHeadersProfile): Promise<{ response: Response; sessionId: string | null }> {
    const headers = this.headers(wire, profile);
    headers.set("content-type", "application/json");
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(frame), signal, redirect: "manual" });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new McpHttpError("network", "request failed");
    }
    if (!response.ok) {
      const detail = await readHttpErrorDetail(response, signal);
      throw new McpHttpError(
        "status",
        `HTTP ${response.status}`,
        response.status,
        response.headers.get("www-authenticate") ?? undefined,
        detail?.detail,
        {
          ...(detail?.rpcCode === undefined ? {} : { rpcCode: detail.rpcCode }),
          ...(detail?.supportedVersions ? { supportedVersions: detail.supportedVersions } : {}),
        },
      );
    }
    return { response, sessionId: profile ? null : response.headers.get("mcp-session-id") };
  }

  private async streamableCall(id: number, frame: unknown, signal: AbortSignal, wire: WireState = this.wireState(), profile?: RequestHeadersProfile): Promise<{ result: unknown; sessionId: string | null }> {
    const { response, sessionId } = await this.post(this.target.url, frame, signal, wire, profile);
    const answered: WireState = { ...wire, sessionId: sessionId ?? wire.sessionId };
    const answerRequests = !profile && this.era !== "modern";
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("application/json")) {
      const parsed = parseMessage(await readBounded(response, this.maxBytes));
      this.deliverNotifications(parsed, answered, answerRequests);
      const message = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).find((entry) => entry.id === id && isResponse(entry));
      if (!message) throw new McpHttpError("protocol", "response did not answer the request");
      return { result: unwrap(message), sessionId };
    }
    if (type.startsWith("text/event-stream")) {
      let found: JsonRpcMessage | undefined;
      await readSse(response, signal, (event) => {
        if (event.event !== "message") return undefined;
        const parsed = parseMessage(event.data);
        this.deliverNotifications(parsed, answered, answerRequests);
        const message = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).find((entry) => entry.id === id && isResponse(entry));
        if (!message) return undefined;
        found = message;
        return "stop";
      }, this.maxBytes, { lastEventAtEnd: true });
      if (signal.aborted) throw new McpHttpError("network", "aborted");
      if (!found) throw new McpHttpError("protocol", "event stream ended without the response");
      return { result: unwrap(found), sessionId };
    }
    drain(response);
    throw new McpHttpError("protocol", "unexpected content type");
  }

  private openSseStream(signal: AbortSignal): Promise<string> {
    if (this.sseEndpoint) return this.sseEndpoint;
    this.sseEndpoint = new Promise<string>((resolveEndpoint, rejectEndpoint) => {
      let settled = false;
      const fail = (error: Error) => {
        this.sseFailure = error;
        if (!settled) {
          settled = true;
          rejectEndpoint(error);
        }
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
      };
      const headers = this.headers();
      headers.set("accept", "text/event-stream");
      // The caller's signal covers only the opening: later requests are answered on this stream.
      const opening = new AbortController();
      const abortOpening = () => opening.abort(signal.reason);
      signal.addEventListener("abort", abortOpening, { once: true });
      if (signal.aborted) abortOpening();
      const streamSignal = AbortSignal.any([opening.signal, this.sseAbort.signal]);
      this.fetchImpl(this.target.url, { method: "GET", headers, signal: streamSignal, redirect: "manual" })
        .then(async (response) => {
          if (!response.ok) {
            const detail = await readHttpErrorDetail(response, streamSignal);
            throw new McpHttpError(
              "status",
              `HTTP ${response.status}`,
              response.status,
              response.headers.get("www-authenticate") ?? undefined,
              detail?.detail,
              {
                ...(detail?.rpcCode === undefined ? {} : { rpcCode: detail.rpcCode }),
                ...(detail?.supportedVersions ? { supportedVersions: detail.supportedVersions } : {}),
              },
            );
          }
          await readSse(response, this.sseAbort.signal, (event) => {
            if (event.event === "endpoint") {
              if (!settled) {
                settled = true;
                try {
                  const endpoint = new URL(event.data, this.target.url);
                  // Security: every POST to it carries this server's configured headers, so an endpoint on another origin
                  // would hand them to whoever the server names - a loopback port, a private address, another host.
                  if (endpoint.origin !== new URL(this.target.url).origin) throw new Error("another origin");
                  resolveEndpoint(endpoint.toString());
                  signal.removeEventListener("abort", abortOpening);
                } catch {
                  rejectEndpoint(new McpHttpError("protocol", "invalid endpoint event"));
                }
              }
              return undefined;
            }
            if (event.event !== "message") return undefined;
            const parsed = parseMessage(event.data);
            this.deliverNotifications(parsed);
            for (const message of Array.isArray(parsed) ? parsed : parsed ? [parsed] : []) {
              if (!isResponse(message)) continue;
              const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
              if (!entry) continue;
              this.pending.delete(message.id as number);
              try {
                entry.resolve(unwrap(message));
              } catch (error) {
                entry.reject(error instanceof Error ? error : new McpHttpError("protocol", String(error)));
              }
            }
            return undefined;
          }, this.maxBytes, { perEventLimit: true });
          fail(new McpHttpError("network", "event stream ended"));
        })
        .catch((error: unknown) => {
          fail(error instanceof McpHttpError ? error : new McpHttpError("network", "event stream failed"));
        })
        .finally(() => signal.removeEventListener("abort", abortOpening));
    });
    return this.sseEndpoint;
  }

  private async ssePost(frame: unknown, signal: AbortSignal, wire?: WireState): Promise<void> {
    const endpoint = await this.openSseStream(signal);
    if (this.sseFailure) throw this.sseFailure;
    const { response } = await this.post(endpoint, frame, signal, wire);
    drain(response);
  }

  private sseRequest(id: number, frame: unknown, signal: AbortSignal): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(new McpHttpError("network", "aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      this.ssePost(frame, signal).catch((error: unknown) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new McpHttpError("network", String(error)));
      });
    });
  }

  /** Every MCP party must answer ping; other server requests are refused at once, or the server holds its reply until timeout.
   * `wire`: the session they came on. A handshake under way has one the client does not use yet. */
  private deliverNotifications(parsed: JsonRpcMessage | JsonRpcMessage[] | null, wire?: WireState, answerRequests = this.era !== "modern"): void {
    for (const message of Array.isArray(parsed) ? parsed : parsed ? [parsed] : []) {
      if (typeof message.method !== "string") continue;
      if (message.id === undefined) this.onNotification?.(message);
      else if (answerRequests && (typeof message.id === "string" || typeof message.id === "number")) {
        void this.answerRequest(message.id, message.method, wire);
      }
    }
  }

  private async answerRequest(id: string | number, method: string, wire?: WireState): Promise<void> {
    if (this.closed || (this.era === "modern" && this.target.type !== "sse")) return;
    const frame = method === "ping"
      ? { jsonrpc: "2.0", id, result: {} }
      : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not supported by this client" } };
    try {
      if (this.target.type === "sse") await this.ssePost(frame, AbortSignal.timeout(10_000));
      else drain((await this.post(this.target.url, frame, AbortSignal.timeout(10_000), wire)).response);
    } catch {
    }
  }
}

// Node 24's fetch hangs on plain http:// through its env proxy, so such a request goes to HTTP_PROXY in absolute form, as curl does.

function isLoopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** NO_PROXY by curl's rules: names match themselves and subdomains, IP literals match same-family CIDR entries, `*` matches all, and a port must match. */
export function bypassesProxy(target: URL, noProxy: string): boolean {
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isLoopback(host)) return true;
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const cidr = /^([^/%]+)\/(\d+)$/.exec(entry);
    if (cidr) {
      const family = isIP(cidr[1]);
      const prefix = Number(cidr[2]);
      if (family && isIP(host) === family && prefix <= (family === 4 ? 32 : 128)) {
        const type = family === 4 ? "ipv4" : "ipv6";
        const subnet = new BlockList();
        subnet.addSubnet(cidr[1], prefix, type);
        if (subnet.check(host, type)) return true;
      }
      continue;
    }
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    const hostPort = !bracketed && entry.split(":").length === 2 ? entry.split(":") : undefined;
    const name = (bracketed?.[1] ?? hostPort?.[0] ?? entry).replace(/^\*?\./, "");
    const entryPort = bracketed?.[2] ?? hostPort?.[1];
    if (entryPort && entryPort !== port) continue;
    if (name && (host === name || host.endsWith(`.${name}`))) return true;
  }
  return false;
}

const decoded = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

export function plainHttpProxyFetch(env: Record<string, string | undefined>, fallback: typeof fetch = fetch): typeof fetch | undefined {
  const configured = env.http_proxy || env.HTTP_PROXY;
  if (!configured) return undefined;
  let proxy: URL;
  try {
    proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) ? configured : `http://${configured}`);
    if (proxy.protocol !== "http:" && proxy.protocol !== "https:") return undefined;
  } catch { return undefined; }
  const noProxy = [env.no_proxy, env.NO_PROXY].filter(Boolean).join(",");
  const authorization = proxy.username
    ? `Basic ${Buffer.from(`${decoded(proxy.username)}:${decoded(proxy.password)}`).toString("base64")}`
    : undefined;
  const proxied = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    const body = init.body;
    if (input instanceof Request || target.protocol !== "http:" || bypassesProxy(target, noProxy) || (body != null && typeof body !== "string")) {
      return fallback(input, init);
    }
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    headers.host = target.host;
    if (authorization) headers["proxy-authorization"] = authorization;
    if (typeof body === "string") headers["content-length"] = String(Buffer.byteLength(body));
    return new Promise<Response>((resolve, reject) => {
      const send = proxy.protocol === "https:" ? httpsRequest : httpRequest;
      const request = send({
        host: proxy.hostname.replace(/^\[|\]$/g, ""),
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: init.method ?? "GET",
        path: target.href,
        headers,
        ...(init.signal ? { signal: init.signal } : {}),
      });
      request.on("response", (response: IncomingMessage) => {
        const status = response.statusCode ?? 502;
        const received = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) received.append(name, entry);
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) response.resume();
        try {
          resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, statusText: response.statusMessage, headers: received }));
        } catch (error) {
          response.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      request.on("error", reject);
      request.end(body ?? undefined);
    });
  };
  return proxied as typeof fetch;
}
