import { McpHttpError } from "./mcp-errors.ts";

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
