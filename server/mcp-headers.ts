import { McpHttpError, parseSupportedVersions } from "./mcp-errors.ts";

export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_META = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
export const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const PROTOCOL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isProtocolVersion(value: unknown): value is string {
  return typeof value === "string" && PROTOCOL_VERSION_PATTERN.test(value);
}

export function bestLegacyVersion(versions: readonly string[], exclude: ReadonlySet<string> = new Set()): string | undefined {
  return versions
    .filter((version) => isProtocolVersion(version) && version <= LEGACY_PROTOCOL_VERSION && !exclude.has(version))
    .sort((a, b) => a < b ? 1 : a > b ? -1 : 0)[0];
}

export type HeaderPrimitive = "string" | "integer" | "boolean";

export interface ToolHeaderField {
  path: string[];
  header: string;
  kind: HeaderPrimitive;
}

type ToolHeaderSchema = { ok: true; fields: ToolHeaderField[] } | { ok: false };

const HTTP_FIELD_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_SCHEMA_MAP_KEYWORDS = ["patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"] as const;
const HEADER_SCHEMA_SUBSCHEMA_KEYWORDS = [
  "items", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "contains",
  "propertyNames", "not", "if", "then", "else", "contentSchema", "allOf", "oneOf", "anyOf", "prefixItems",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseToolHeaderSchema(inputSchema: unknown): ToolHeaderSchema {
  const fields: ToolHeaderField[] = [];
  const names = new Set<string>();
  const pending: Array<{ node: unknown; path: string[]; reachable: boolean }> = [{ node: inputSchema, path: [], reachable: true }];
  while (pending.length) {
    const entry = pending.pop()!;
    if (!isRecord(entry.node)) continue;
    const node = entry.node;
    const reachable = entry.reachable && !Object.hasOwn(node, "$ref");
    if (Object.hasOwn(node, "x-mcp-header")) {
      const header = node["x-mcp-header"];
      const kind = node.type;
      if (typeof header !== "string" || !HTTP_FIELD_NAME_TOKEN.test(header) || !reachable || entry.path.length === 0
        || (kind !== "string" && kind !== "integer" && kind !== "boolean") || names.has(header.toLowerCase())) {
        return { ok: false };
      }
      names.add(header.toLowerCase());
      fields.push({ path: entry.path, header: `Mcp-Param-${header}`, kind });
    }
    if (isRecord(node.properties)) {
      for (const [name, child] of Object.entries(node.properties)) {
        pending.push({ node: child, path: [...entry.path, name], reachable });
      }
    }
    for (const keyword of HEADER_SCHEMA_MAP_KEYWORDS) {
      const value = node[keyword];
      if (!isRecord(value)) continue;
      for (const child of Object.values(value)) pending.push({ node: child, path: entry.path, reachable: false });
    }
    for (const keyword of HEADER_SCHEMA_SUBSCHEMA_KEYWORDS) {
      const value = node[keyword];
      if (Array.isArray(value)) {
        for (const child of value) pending.push({ node: child, path: entry.path, reachable: false });
      } else if (isRecord(value)) {
        pending.push({ node: value, path: entry.path, reachable: false });
      }
    }
  }
  return { ok: true, fields };
}

export function encodeMcpHeaderValue(value: string): string {
  const sentinel = value.startsWith("=?base64?") && value.endsWith("?=");
  let encode = sentinel;
  if (!encode && value.length > 0) {
    const first = value.charCodeAt(0);
    const last = value.charCodeAt(value.length - 1);
    encode = first === 0x20 || first === 0x09 || last === 0x20 || last === 0x09;
  }
  if (!encode) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code === 0x09) continue;
      if (code < 0x20 || code > 0x7e) {
        encode = true;
        break;
      }
    }
  }
  return encode ? `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=` : value;
}

function headerArgumentText(value: unknown, kind: HeaderPrimitive, header: string): string {
  if (kind === "string" && typeof value === "string") return value;
  if (kind === "boolean" && typeof value === "boolean") return value ? "true" : "false";
  if (kind === "integer" && typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new McpHttpError("protocol", `MCP tool argument for ${header} must be ${kind === "integer" ? "an" : "a"} ${kind}`);
}

export function toolHeaderValues(fields: readonly ToolHeaderField[], args: unknown): Array<[string, string]> {
  if (!isRecord(args) || fields.length === 0) return [];
  const headers: Array<[string, string]> = [];
  for (const field of fields) {
    let value: unknown = args;
    for (const segment of field.path) {
      if (!isRecord(value) || !Object.hasOwn(value, segment)) {
        value = undefined;
        break;
      }
      value = value[segment];
    }
    if (value === undefined || value === null) continue;
    headers.push([field.header, encodeMcpHeaderValue(headerArgumentText(value, field.kind, field.header))]);
  }
  return headers;
}

export function mcpNameFor(method: string, params: unknown): string | undefined {
  if (!isRecord(params)) return undefined;
  if (method === "resources/read") return typeof params.uri === "string" ? params.uri : undefined;
  if (method === "tools/call" || method === "prompts/get") return typeof params.name === "string" ? params.name : undefined;
  return undefined;
}

export function isHeaderMismatch(error: unknown): boolean {
  return error instanceof McpHttpError && error.status === 400 && error.rpcCode === -32020;
}

export interface RequestHeadersProfile {
  modernVersion: string;
  method?: string;
  name?: string;
  paramHeaders?: ReadonlyArray<readonly [string, string]>;
}

export function withModernParams(
  params: unknown,
  negotiatedVersion: string,
  clientInfo: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): { params: Record<string, unknown>; version: string } {
  const base = isRecord(params) ? { ...params } : {};
  const meta = isRecord(base._meta) ? { ...base._meta } : {};
  const requested = meta[PROTOCOL_VERSION_META];
  const effective = isProtocolVersion(requested) ? requested : negotiatedVersion;
  meta[PROTOCOL_VERSION_META] = effective;
  if (!isRecord(meta[CLIENT_INFO_META])) meta[CLIENT_INFO_META] = clientInfo;
  if (!isRecord(meta[CLIENT_CAPABILITIES_META])) meta[CLIENT_CAPABILITIES_META] = clientCapabilities;
  base._meta = meta;
  return { params: base, version: effective };
}

export function validateModernResult(value: unknown): unknown {
  if (!isRecord(value)) throw new McpHttpError("protocol", "invalid MCP result");
  if (value.resultType === undefined || value.resultType === "complete") return value;
  if (value.resultType === "input_required") throw new McpHttpError("protocol", "MCP input required results are not supported");
  throw new McpHttpError("protocol", "invalid MCP resultType");
}

export function buildModernInitializedResult(result: Record<string, unknown>): Record<string, unknown> {
  const meta = isRecord(result._meta) ? result._meta : undefined;
  const serverInfo = meta && isRecord(meta[SERVER_INFO_META])
    ? meta[SERVER_INFO_META]
    : isRecord(result.serverInfo) ? result.serverInfo : undefined;
  const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
  return {
    protocolVersion: MODERN_PROTOCOL_VERSION,
    capabilities,
    ...(serverInfo ? { serverInfo } : {}),
    ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
  };
}

export function discoveryFallbackFor(
  error: unknown,
  aborted: boolean,
  closed: boolean,
): { kind: "legacy"; version: string } | undefined {
  if (aborted || closed || !(error instanceof McpHttpError)) return undefined;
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

export function applyModernHeaders(headers: Headers, profile: RequestHeadersProfile): Headers {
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

export function filterModernToolsList(
  result: unknown,
  params: unknown,
  toolHeaders: Map<string, ToolHeaderField[]>,
): unknown {
  if (!isRecord(result) || !Array.isArray(result.tools)) return result;
  if (!(isRecord(params) && params.cursor !== undefined)) toolHeaders.clear();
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
      if (name !== undefined) toolHeaders.delete(name);
      continue;
    }
    if (name !== undefined) {
      if (parsed.fields.length) toolHeaders.set(name, parsed.fields);
      else toolHeaders.delete(name);
    }
    tools.push(tool);
  }
  return filtered ? { ...result, tools } : result;
}
