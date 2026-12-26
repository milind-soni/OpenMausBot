// This client never logs a header value.
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

import type { RemoteMcpSpec } from "./contracts.ts";
import { McpHttpError, McpRpcError } from "./mcp-errors.ts";
import {
  encodeMcpHeaderValue,
  isHeaderMismatch,
  mcpNameFor,
  parseToolHeaderSchema,
  toolHeaderValues,
  type RequestHeadersProfile,
  type ToolHeaderField,
} from "./mcp-headers.ts";

export { McpHttpError, McpRpcError } from "./mcp-errors.ts";
export type { McpHttpFailure } from "./mcp-errors.ts";

/** Whop's official server lists 425 tools in 1.2 MB of JSON (one tool ~51 KB), so a 1 MB cap refused it. */
export const MAX_REMOTE_MCP_BYTES = 32 * 1024 * 1024;
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_META = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const PROTOCOL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ERROR_BODY_MAX_BYTES = 4_096;
const ERROR_BODY_TIMEOUT_MS = 1_000;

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

function isProtocolVersion(value: unknown): value is string {
  return typeof value === "string" && PROTOCOL_VERSION_PATTERN.test(value);
}

function parseSupportedVersions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const versions: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const version = entry.trim();
    if (!version || version.length > 40 || versions.includes(version)) continue;
    versions.push(version);
    if (versions.length === 8) break;
  }
  return versions;
}

function bestLegacyVersion(versions: readonly string[], exclude: ReadonlySet<string> = new Set()): string | undefined {
  return versions
    .filter((version) => isProtocolVersion(version) && version <= LEGACY_PROTOCOL_VERSION && !exclude.has(version))
    .sort((a, b) => a < b ? 1 : a > b ? -1 : 0)[0];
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

interface HttpErrorDetail {
  detail?: string;
  rpcCode?: number;
  supportedVersions?: string[];
}

function extractJsonErrorDetail(parsed: unknown): HttpErrorDetail | undefined {
  if (!isRecord(parsed)) return undefined;
  const rpcCode = isRecord(parsed.error) && Number.isSafeInteger(parsed.error.code) ? parsed.error.code as number : undefined;
  const supportedVersions = isRecord(parsed.error) && isRecord(parsed.error.data)
    ? parseSupportedVersions(parsed.error.data.supported)
    : [];
  let detail: string | undefined;
  if (isRecord(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
    const base = parsed.error.message.trim();
    detail = supportedVersions.length ? `${base} (supported: ${supportedVersions.join(", ")})` : base;
  } else if (typeof parsed.error_description === "string" && parsed.error_description.trim()) {
    detail = parsed.error_description.trim();
  } else if (typeof parsed.error === "string" && parsed.error.trim()) {
    detail = parsed.error.trim();
  } else if (typeof parsed.detail === "string" && parsed.detail.trim()) {
    detail = parsed.detail.trim();
  } else if (typeof parsed.message === "string" && parsed.message.trim()) {
    detail = parsed.message.trim();
  }
  if (!detail && rpcCode === undefined && !supportedVersions.length) return undefined;
  return {
    ...(detail ? { detail } : {}),
    ...(rpcCode === undefined ? {} : { rpcCode }),
    ...(supportedVersions.length ? { supportedVersions } : {}),
  };
}

async function readHttpErrorDetail(response: Response, signal?: AbortSignal): Promise<HttpErrorDetail | undefined> {
  const mime = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (mime !== "application/json" && mime !== "application/problem+json" && !mime.endsWith("+json")) {
    drain(response);
    return undefined;
  }
  if (signal?.aborted) {
    drain(response);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let settled = false;
  let timedOut = false;
  let wakeAbort: (() => void) | undefined;
  const aborted = new Promise<null>((resolve) => {
    const trigger = () => {
      if (settled) return;
      timedOut = true;
      void reader.cancel().catch(() => {});
      resolve(null);
    };
    wakeAbort = trigger;
    if (signal?.aborted) trigger();
  });
  const timer = setTimeout(() => wakeAbort?.(), ERROR_BODY_TIMEOUT_MS);
  if (wakeAbort) signal?.addEventListener("abort", wakeAbort, { once: true });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), aborted]);
      if (!next || timedOut) return undefined;
      const { value, done } = next;
      if (done) {
        text += decoder.decode();
        break;
      }
      bytes += value.byteLength;
      if (bytes > ERROR_BODY_MAX_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    try {
      return extractJsonErrorDetail(JSON.parse(text));
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  } finally {
    settled = true;
    clearTimeout(timer);
    if (wakeAbort) signal?.removeEventListener("abort", wakeAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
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
  private nextId = 1;
  private closed = false;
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
      if (negotiated.kind === "modern") return negotiated.result;
      return this.initializeLegacy(clientName, signal, options, negotiated.version);
    }
    return this.initializeLegacy(clientName, signal, options, LEGACY_PROTOCOL_VERSION);
  }

  /** A discovery exchange opens a session on a later revision than `initialize` may negotiate, and the
   * Streamable HTTP rules refuse a request whose `MCP-Protocol-Version` header disagrees with its `_meta`. */
  adoptDiscoveryVersion(version: string): void {
    if (!isProtocolVersion(version) || this.era === "modern" || (this.protocolVersion !== null && this.protocolVersion >= version)) return;
    this.protocolVersion = version;
  }

  async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    const modernVersion = this.era === "modern" && this.target.type === "http" && this.protocolVersion ? this.protocolVersion : undefined;
    if (modernVersion === undefined) return this.performRequest(method, params, signal);
    if (method === "tools/call") {
      const before = this.toolHeaderSignature(params);
      try {
        return await this.performRequest(method, params, signal, modernVersion);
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
        return this.performRequest(method, params, signal, modernVersion);
      }
    }
    const result = await this.performRequest(method, params, signal, modernVersion);
    return method === "tools/list" ? this.handleToolsList(result, params) : result;
  }

  async notify(method: string, params: unknown, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    const frame = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
    if (this.target.type === "sse") {
      await this.ssePost(frame, signal);
      return;
    }
    const modern = this.era === "modern";
    if (modern && (method === "notifications/initialized" || method === "notifications/cancelled")) return;
    const response = await this.post(this.target.url, frame, signal, modern
      ? { modernVersion: this.protocolVersion ?? MODERN_PROTOCOL_VERSION }
      : undefined);
    drain(response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sseAbort.abort();
    for (const entry of this.pending.values()) entry.reject(new McpHttpError("network", "client closed"));
    this.pending.clear();
    // Streamable HTTP: end the session. Many servers answer 405 here.
    if (this.sessionId && this.target.type !== "sse" && this.era !== "modern") {
      try {
        const headers = this.headers();
        headers.set("mcp-session-id", this.sessionId);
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
      result = await this.performRequest("server/discover", {}, signal, MODERN_PROTOCOL_VERSION, false);
    } catch (error) {
      const fallback = this.discoveryFallback(error, signal);
      if (fallback) return fallback;
      throw error;
    }
    if (!isRecord(result)) return { kind: "legacy", version: LEGACY_PROTOCOL_VERSION };
    if (result.resultType !== undefined && result.resultType !== "complete") this.validateModernResult(result);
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
    const meta = isRecord(result._meta) ? result._meta : undefined;
    const serverInfo = meta && isRecord(meta[SERVER_INFO_META])
      ? meta[SERVER_INFO_META]
      : isRecord(result.serverInfo) ? result.serverInfo : undefined;
    const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
    const initialized = {
      protocolVersion: MODERN_PROTOCOL_VERSION,
      capabilities,
      ...(serverInfo ? { serverInfo } : {}),
      ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
    };
    this.era = "modern";
    this.protocolVersion = MODERN_PROTOCOL_VERSION;
    this.sessionId = null;
    if (extensions) this.extensions = "ok";
    return { kind: "modern", result: initialized };
  }

  private discoveryFallback(error: unknown, signal: AbortSignal): { kind: "legacy"; version: string } | undefined {
    if (signal.aborted || this.closed || !(error instanceof McpHttpError)) return undefined;
    if (error.kind === "status" && (error.status === 401 || error.status === 403)) return undefined;
    if (error.rpcCode === -32020 || error.rpcCode === -32021) return undefined;
    if (error.rpcCode === -32022) {
      const legacy = bestLegacyVersion(parseSupportedVersions(error.supportedVersions));
      return legacy ? { kind: "legacy", version: legacy } : undefined;
    }
    if (error.kind === "status" && error.status !== undefined && error.status >= 400 && error.status < 500) {
      return { kind: "legacy", version: LEGACY_PROTOCOL_VERSION };
    }
    if (error.kind === "protocol") return { kind: "legacy", version: LEGACY_PROTOCOL_VERSION };
    return undefined;
  }

  private async initializeLegacy(
    clientName: string,
    signal: AbortSignal,
    options: { extensions?: Record<string, unknown> },
    offeredVersion: string,
  ): Promise<unknown> {
    let version = isProtocolVersion(offeredVersion) ? offeredVersion : LEGACY_PROTOCOL_VERSION;
    let useExtensions = Boolean(options.extensions && Object.keys(options.extensions).length);
    const tried = new Set<string>([version]);
    let result: unknown;
    let settled = false;
    for (let attempt = 0; attempt < 4 && !settled; attempt += 1) {
      const params = {
        protocolVersion: version,
        capabilities: useExtensions ? { extensions: options.extensions } : {},
        clientInfo: { name: clientName, version: "1" },
      };
      try {
        result = await this.performRequest("initialize", params, signal);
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
              this.sessionId = null;
              continue;
            }
          }
        }
        if (useExtensions && (error instanceof McpRpcError || (error instanceof McpHttpError && error.status === 400))) {
          this.sessionId = null;
          useExtensions = false;
          this.extensions = "refused";
          continue;
        }
        throw error;
      }
    }
    if (!settled) throw new McpHttpError("protocol", "MCP initialize failed");
    // The session speaks the offered revision only: a server echoing a newer one must not put it on the wire.
    if (isRecord(result) && isProtocolVersion(result.protocolVersion)) {
      this.protocolVersion = result.protocolVersion <= version ? result.protocolVersion : version;
    }
    await this.notify("notifications/initialized", undefined, signal);
    return result;
  }

  private async performRequest(
    method: string,
    params: unknown,
    signal: AbortSignal,
    modernVersion?: string,
    validate = true,
  ): Promise<unknown> {
    if (this.closed) throw new McpHttpError("protocol", "client closed");
    if (signal.aborted) throw new McpHttpError("network", "aborted");
    let outgoing = params;
    let profile: RequestHeadersProfile | undefined;
    if (modernVersion !== undefined) {
      const modern = this.withModernParams(params, modernVersion);
      outgoing = modern.params;
      const name = mcpNameFor(method, modern.params);
      const paramHeaders = method === "tools/call" ? this.toolCallHeaders(modern.params) : undefined;
      profile = {
        modernVersion: modern.version,
        method,
        ...(name === undefined ? {} : { name: encodeMcpHeaderValue(name) }),
        ...(paramHeaders ? { paramHeaders } : {}),
      };
    }
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, ...(outgoing === undefined ? {} : { params: outgoing }) };
    const onAbort = () => {
      void this.notify("notifications/cancelled", { requestId: id, reason: "Request cancelled" }, AbortSignal.timeout(2_000)).catch(() => {});
    };
    if (modernVersion === undefined && method !== "initialize") signal.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = this.target.type === "sse"
        ? this.sseRequest(id, frame, signal)
        : this.streamableRequest(id, frame, signal, profile);
      const value = await reply;
      return modernVersion !== undefined && validate ? this.validateModernResult(value) : value;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private withModernParams(params: unknown, negotiatedVersion: string): { params: Record<string, unknown>; version: string } {
    const base = isRecord(params) ? { ...params } : {};
    const meta = isRecord(base._meta) ? { ...base._meta } : {};
    const requested = meta[PROTOCOL_VERSION_META];
    const effective = isProtocolVersion(requested) ? requested : negotiatedVersion;
    meta[PROTOCOL_VERSION_META] = effective;
    if (!isRecord(meta[CLIENT_INFO_META])) meta[CLIENT_INFO_META] = this.clientInfo;
    if (!isRecord(meta[CLIENT_CAPABILITIES_META])) meta[CLIENT_CAPABILITIES_META] = this.clientCapabilities;
    base._meta = meta;
    return { params: base, version: effective };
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

  private handleToolsList(result: unknown, params: unknown): unknown {
    if (!isRecord(result) || !Array.isArray(result.tools)) return result;
    if (!(isRecord(params) && params.cursor !== undefined)) this.toolHeaders.clear();
    let filtered = false;
    const tools: unknown[] = [];
    for (const tool of result.tools) {
      if (!isRecord(tool)) {
        tools.push(tool);
        continue;
      }
      const name = typeof tool.name === "string" ? tool.name : undefined;
      const parsed = parseToolHeaderSchema(tool.inputSchema);
      if (!parsed.ok) {
        filtered = true;
        if (name !== undefined) this.toolHeaders.delete(name);
        continue;
      }
      if (name !== undefined) {
        if (parsed.fields.length) this.toolHeaders.set(name, parsed.fields);
        else this.toolHeaders.delete(name);
      }
      tools.push(tool);
    }
    return filtered ? { ...result, tools } : result;
  }

  private validateModernResult(value: unknown): unknown {
    if (!isRecord(value)) throw new McpHttpError("protocol", "invalid MCP result");
    if (value.resultType === undefined || value.resultType === "complete") return value;
    if (value.resultType === "input_required") throw new McpHttpError("protocol", "MCP input required results are not supported");
    throw new McpHttpError("protocol", "invalid MCP resultType");
  }

  private headers(profile?: RequestHeadersProfile): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(this.target.headers)) headers.set(name, value);
    headers.set("accept", "application/json, text/event-stream");
    if (profile) {
      headers.delete("mcp-session-id");
      headers.set("mcp-protocol-version", profile.modernVersion);
      headers.delete("mcp-method");
      headers.delete("mcp-name");
      if (profile.method !== undefined) {
        headers.set("mcp-method", profile.method);
        if (profile.name !== undefined) headers.set("mcp-name", profile.name);
      }
      const existing: string[] = [];
      headers.forEach((_value, name) => {
        if (name.toLowerCase().startsWith("mcp-param-")) existing.push(name);
      });
      for (const name of existing) headers.delete(name);
      if (profile.method === "tools/call") {
        for (const [name, value] of profile.paramHeaders ?? []) headers.set(name, value);
      }
      return headers;
    }
    if (this.sessionId) headers.set("mcp-session-id", this.sessionId);
    if (this.protocolVersion) headers.set("mcp-protocol-version", this.protocolVersion);
    return headers;
  }

  private async post(url: string, frame: unknown, signal: AbortSignal, profile?: RequestHeadersProfile): Promise<Response> {
    const headers = this.headers(profile);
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
    const session = response.headers.get("mcp-session-id");
    if (session && !profile) this.sessionId = session;
    return response;
  }

  private async streamableRequest(id: number, frame: unknown, signal: AbortSignal, profile?: RequestHeadersProfile): Promise<unknown> {
    const response = await this.post(this.target.url, frame, signal, profile);
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("application/json")) {
      const parsed = parseMessage(await readBounded(response, this.maxBytes));
      this.deliverNotifications(parsed);
      const message = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).find((entry) => entry.id === id && isResponse(entry));
      if (!message) throw new McpHttpError("protocol", "response did not answer the request");
      return unwrap(message);
    }
    if (type.startsWith("text/event-stream")) {
      let found: JsonRpcMessage | undefined;
      await readSse(response, signal, (event) => {
        if (event.event !== "message") return undefined;
        const parsed = parseMessage(event.data);
        this.deliverNotifications(parsed);
        const message = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).find((entry) => entry.id === id && isResponse(entry));
        if (!message) return undefined;
        found = message;
        return "stop";
      }, this.maxBytes, { lastEventAtEnd: true });
      if (signal.aborted) throw new McpHttpError("network", "aborted");
      if (!found) throw new McpHttpError("protocol", "event stream ended without the response");
      return unwrap(found);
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

  private async ssePost(frame: unknown, signal: AbortSignal): Promise<void> {
    const endpoint = await this.openSseStream(signal);
    if (this.sseFailure) throw this.sseFailure;
    const response = await this.post(endpoint, frame, signal);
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

  /** Every MCP party must answer ping; other server requests are refused at once, or the server holds its reply until timeout. */
  private deliverNotifications(parsed: JsonRpcMessage | JsonRpcMessage[] | null): void {
    for (const message of Array.isArray(parsed) ? parsed : parsed ? [parsed] : []) {
      if (typeof message.method !== "string") continue;
      if (message.id === undefined) this.onNotification?.(message);
      else if (this.era !== "modern" && (typeof message.id === "string" || typeof message.id === "number")) {
        void this.answerRequest(message.id, message.method);
      }
    }
  }

  private async answerRequest(id: string | number, method: string): Promise<void> {
    if (this.closed || (this.era === "modern" && this.target.type !== "sse")) return;
    const frame = method === "ping"
      ? { jsonrpc: "2.0", id, result: {} }
      : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not supported by this client" } };
    try {
      if (this.target.type === "sse") await this.ssePost(frame, AbortSignal.timeout(10_000));
      else drain(await this.post(this.target.url, frame, AbortSignal.timeout(10_000)));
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
