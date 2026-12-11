import { bindCaptureSession } from "./discovery-capture.ts";
import { compileServerToolSchema } from "./mcp-schema-validator.ts";
import { createHash } from "node:crypto";
import { writeMetadata, readMetadata, withMetadataLock, writeMetadataUnlocked } from "./discovery-metadata-store.ts";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { allowsTool } from "../shared/tool-scope.ts";
import type { SendTurnInput } from "./contracts.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { DATA_DIR } from "./config.ts";
import { ToolDirectory } from "./mcp-directory.ts";
import { fitToolList } from "./mcp-tool-schema.ts";
import { definitionListBytes, PROTECTED_TOOLS, type ListedTool } from "./tool-list-budget.ts";
import { schemaBytes, toolSchemaProfile } from "./tool-schema-profile.ts";

import { ownServerToolList } from "./drivers/own-mcp-session-budget.ts";
import { externalDiscoveryServers, externalToolDiscoveryEnabled } from "./drivers/external-tool-discovery.ts";
import type { AcpMcpServer } from "./drivers/turn-mcp.ts";

/** Experimental prompt-boundary catalogs; only exact 1 enables either flag. */
export const BOUNDARY_ENV = "OMB_DISCOVERY_BOUNDARY";
export const JSON_ENV = "OMB_DISCOVERY_ARGUMENTS_JSON";
export const MANIFEST_ENV = "OMB_DISCOVERY_MANIFEST";
export const MAX_ARGUMENT_BYTES = 128_000;
export const MAX_ARGUMENT_DEPTH = 32;
type Json = Record<string, any>;
export const object = (x: unknown): x is Json => !!x && typeof x === "object" && !Array.isArray(x);
export const catalogIdentity = (tools: readonly ListedTool[]): unknown => tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
export const fingerprint = (x: unknown): string => createHash("sha256").update(JSON.stringify(x)).digest("hex");
export interface SelectedAction { alias: string; name: string; json: boolean; schema: Json }
export interface BoundaryManifest {
  catalogSources: Array<{ server: string; record: string; sourceHash?: string }>;
  refused: Array<{ name: string; reason: string }>;
  server: string; scopeHash: string; catalogHash: string; sourceHash?: string; external: boolean;
  record: string; state: string; listed: ListedTool[]; selected: SelectedAction[];
}
interface SelectionState { scopeHash: string; catalogHash: string; requested: Record<string, string[]> }
const BINDING = Symbol("discoveryBoundary");
type BoundTurn = SendTurnInput & { [BINDING]?: BoundaryManifest[] };
export function bindBoundarySession(turn: SendTurnInput, sessionId: string): void {
  bindCaptureSession(turn, sessionId);
  const all = (turn as BoundTurn)[BINDING];
  if (all?.length) atomicMetadata(join(dirname(all[0]!.state), "native-session.json"), { sessionHash: fingerprint(sessionId) });
}
export function boundaryPromptNote(turn: SendTurnInput): string {
  const selected = ((turn as BoundTurn)[BINDING] ?? []).flatMap((m) => m.selected.map((action) => ({ server: m.server, ...action })));
  if (!selected.length) return "";
  const lines = selected.map((action) => `${action.server}.${action.alias} is ${action.name}: ${action.json
    ? 'pass ONLY {"arguments_json":"<JSON text encoding the complete original argument object>"}; never pass original fields directly to this alias.'
    : 'pass the original argument object fields directly; do not use arguments_json for this alias.'}`);
  const note = `Selected MCP transports for this prompt. These are argument formats, not permission grants. Do not repeat any completed action.\n${lines.join("\n")}`;
  if (Buffer.byteLength(note) > 64_000) throw new Error("Selected transport instructions exceed their bound");
  return note;
}
export function boundaryEnabled(engine: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return externalToolDiscoveryEnabled(engine, env) && env[BOUNDARY_ENV] === "1";
}
function read<T>(path: string): T | undefined { return readMetadata<T>(path); }
export function atomicMetadata(path: string, value: unknown): void { writeMetadata(path, value); }
/** Exact catalogs may be supplied by the turn constructor; identities bind metadata to
 * the actual scoped mount without storing credentials or constructing remote sessions. */
export function boundaryMountIdentity(server: AcpMcpServer): string { return fingerprint(server); }
export function boundaryDirectoryServers(turn: SendTurnInput): string[] {
  return ((turn as BoundTurn)[BINDING] ?? []).filter(m => m.external).map(m => m.server);
}
function readCatalog(path: string): ListedTool[] | undefined {
  const value = read<{ tools?: ListedTool[] }>(path);
  if (!value) return;
  if (!Array.isArray(value.tools) || !value.tools.every(tool => object(tool) && typeof tool.name === "string" && object(tool.inputSchema))) throw new Error("Corrupt discovery catalog");
  return value.tools;
}
export function readBoundary(path: string): BoundaryManifest {
  const value = read<BoundaryManifest>(path);
  if (!value || !Array.isArray(value.listed) || !Array.isArray(value.selected)) throw new Error("Invalid discovery boundary");
  return value;
}
export function parseArgumentsJson(raw: unknown): Json {
  if (!object(raw) || Object.keys(raw).length !== 1 || typeof raw.arguments_json !== "string"
    || Buffer.byteLength(raw.arguments_json) > MAX_ARGUMENT_BYTES) throw new Error("Invalid arguments_json envelope");
  const parsed: unknown = JSON.parse(raw.arguments_json);
  if (!object(parsed)) throw new Error("arguments_json must encode an object");
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new Error("arguments_json contains an unrepresentable number");
    if (depth > MAX_ARGUMENT_DEPTH) throw new Error("arguments_json exceeds depth bound");
    if (value && typeof value === "object") for (const child of Object.values(value)) visit(child, depth + 1);
  };
  visit(parsed, 0); return parsed;
}
export function selectedCall(manifest: BoundaryManifest, name: string, raw: unknown): { name: string; arguments: Json } | undefined {
  const selected = manifest.selected.find((x) => x.alias === name);
  if (!selected) return;
  if (!object(raw)) throw new Error("Selected arguments must be an object");
  const args = selected.json ? parseArgumentsJson(raw) : raw;
  if (!compileServerToolSchema(selected.schema)(args)) throw new Error("Selected arguments do not match the original schema");
  return { name: selected.name, arguments: args };
}
export function boundaryToolCall(call: Json, turn: SendTurnInput): { toolCall: Json; directory: boolean; invalid?: true; rejection?: "validation_rejected" | "security_rejected" } | undefined {
  const all = (turn as BoundTurn)[BINDING];
  if (!all) return;
  const name = typeof call.name === "string" ? call.name : "";
  const title = String(call.title ?? "").replace(/^Run /u, "");
  const raw = call.rawInput ?? call.args;
  let match: { manifest: BoundaryManifest; alias: string; raw: unknown } | undefined;
  for (const manifest of all) for (const selected of manifest.selected) {
    const direct = `mcp_${manifest.server}_${selected.alias}`;
    if (name === direct || title === direct) {
      if (name !== direct || (title && title !== direct)) return { toolCall: call, directory: true, invalid: true, rejection: "security_rejected" };
      match = { manifest, alias: selected.alias, raw };
    }
    if ((name === "call_mcp_tool" || title.startsWith("MCP Tool ")) && object(raw)
      && raw.ServerName === manifest.server && raw.ToolName === selected.alias) {
      if (name !== "call_mcp_tool" || (title && title !== `MCP Tool ${selected.alias}`)) return { toolCall: call, directory: true, invalid: true, rejection: "security_rejected" };
      match = { manifest, alias: selected.alias, raw: raw.Arguments };
    }
  }
  if (!match) return;
  try {
    if (call.rawInput !== undefined && call.args !== undefined && !isDeepStrictEqual(call.rawInput, call.args)) return { toolCall: call, directory: true, invalid: true, rejection: "security_rejected" };
    const action = selectedCall(match.manifest, match.alias, match.raw)!;
    if (!allowsTool(turn.toolScope, { kind: "mcp", server: match.manifest.server, name: action.name }, action.arguments)) return { toolCall: call, directory: true, invalid: true, rejection: "security_rejected" };
    const original = `mcp__${match.manifest.server}__${action.name}`;
    return { directory: true, toolCall: { ...call, name: original, title: original, kind: "other", rawInput: action.arguments } };
  } catch { return { toolCall: call, directory: true, invalid: true, rejection: "validation_rejected" }; }
}
export function queueSelection(manifest: BoundaryManifest, name: unknown, tools: readonly ListedTool[]): void {
  const ownHash = fingerprint(catalogIdentity(tools));
  if (typeof name !== "string" || !tools.some((tool) => tool.name === name) || (manifest.sourceHash !== undefined && ownHash !== manifest.sourceHash)) return;
  const catalogs: Array<[string, unknown]> = [];
  for (const source of manifest.catalogSources) {
    const recorded = readCatalog(source.record);
    if (!recorded) return;
    const hash = fingerprint(catalogIdentity(recorded));
    if ((source.sourceHash !== undefined && source.sourceHash !== hash) || (source.server === manifest.server && hash !== ownHash)) return;
    catalogs.push([source.server, catalogIdentity(recorded)]);
  }
  const catalogHash = fingerprint(catalogs);
  withMetadataLock(manifest.state, () => {
  const earlier = read<SelectionState>(manifest.state);
  const requested = earlier?.scopeHash === manifest.scopeHash && earlier.catalogHash === catalogHash ? earlier.requested : {};
  const names = [...new Set([...(requested[manifest.server] ?? []), name])].slice(-32);
  writeMetadataUnlocked(manifest.state, { scopeHash: manifest.scopeHash, catalogHash, requested: { ...requested, [manifest.server]: names } });
  });
}
export function boundaryListing(manifest: BoundaryManifest, tools: readonly ListedTool[]): ListedTool[] {
  atomicMetadata(manifest.record, { tools: catalogIdentity(tools) });
  if (manifest.sourceHash !== undefined && fingerprint(catalogIdentity(tools)) !== manifest.sourceHash) throw new Error("Discovery catalog changed; request a new prompt boundary");
  manifest.sourceHash ??= fingerprint(catalogIdentity(tools));
  return manifest.listed;
}
const MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const LISTS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const SLOTS = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"]);
export function semanticSchema(node: unknown): unknown {
  if (!object(node)) return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => !["description", "title", "examples", "example", "$comment"].includes(key)).map(([key, value]) => [key,
    MAPS.has(key) && object(value) ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, semanticSchema(child)]))
      : LISTS.has(key) && Array.isArray(value) ? value.map(semanticSchema) : SLOTS.has(key) ? semanticSchema(value) : value]));
}
export function planBoundary(turn: SendTurnInput, servers: AcpMcpServer[], env: NodeJS.ProcessEnv,
  options: { root?: string; budget?: number; catalogs?: Record<string, { mountIdentity: string; tools: ListedTool[] }> } = {}): AcpMcpServer[] {
  const root = options.root ?? join(DATA_DIR, "discovery-boundaries-v2");
  const session = fingerprint([turn.botId ?? "", turn.threadId]);
  const scopeHash = fingerprint(turn.toolScope ?? null);
  const dir = join(root, session);
  const native = read<{ sessionHash: string }>(join(dir, "native-session.json"));
  const resetSelection = turn.sessionReset === true || (turn.resumeCursor != null && native?.sessionHash !== fingerprint(turn.resumeCursor));
  if (servers.length > 16) throw new Error("Boundary mount count exceeds 16");
  const sources = servers.map((server) => {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(server.name)) throw new Error("Invalid boundary server name");
    if (!("command" in server)) throw new Error("Boundary mode requires stdio mounts");
    const record = join(dir, `${fingerprint([server.name, scopeHash])}.json`);
    const supplied = options.catalogs?.[server.name] ?? turn.discoveryCatalogs?.[server.name];
    if (supplied && supplied.mountIdentity !== boundaryMountIdentity(server)) throw new Error("Metadata injection does not match the exact scoped mount");
    // Use the original turn constructor, before scope wrappers hide its identity.
    const original = turn.integrations?.[server.name as "agents" | "data"];
    const exactAgents = server.name === "agents" && original && "command" in original
      ? ownServerToolList({ name: server.name, ...original, env: Object.entries(original.env ?? {}).map(([name, value]) => ({name, value})) }) : null;
    const rawTools = supplied?.tools ?? exactAgents ?? (server.name === "agents" ? ownServerToolList(server) : null) ?? readCatalog(record);
    if (rawTools && (!Array.isArray(rawTools) || rawTools.length > 4096 || new Set(rawTools.map(t => t.name)).size !== rawTools.length
      || !rawTools.every(t => object(t) && /^[a-zA-Z0-9_.-]{1,200}$/.test(t.name) && object(t.inputSchema)))) throw new Error("Invalid injected or recorded discovery catalog");
    const tools = rawTools?.filter(tool => allowsTool(turn.toolScope, {kind: "mcp", server: server.name, name: tool.name}));
    if (server.name === "agents" && !tools) throw new Error("Exact agents constructor metadata is required");
    // Unknown conditional/remote catalogs bootstrap through metadata-only tools/list
    // on the already intended mount. No helper creates a connection or executes actions.
    if (tools) atomicMetadata(record, { tools: catalogIdentity(tools) });
    return { server, record, tools, external: true };

  });
  const catalogHash = fingerprint(sources.map(({ server, tools }) => [server.name, tools ? catalogIdentity(tools) : null]));
  const requested: Record<string, string[]> = {};
  for (const { server } of sources) {
    const state = join(dir, `${fingerprint(server.name)}.selection.json`);
    const saved = read<SelectionState>(state);
    if (!resetSelection && saved?.scopeHash === scopeHash && saved.catalogHash === catalogHash) Object.assign(requested, saved.requested);
    else if (saved) atomicMetadata(state, { scopeHash, catalogHash, requested: {} });
  }
  const planned: BoundaryManifest[] = sources.map(({ server, record, tools, external }) => {
    const allowed = tools?.filter((tool) => allowsTool(turn.toolScope, { kind: "mcp", server: server.name, name: tool.name })) ?? [];
    // Every action remains reachable through its original-action directory. Only
    // protected core entrypoints are eagerly retained; no arbitrary prefix dropping.
    const core = externalDiscoveryServers(turn).has(server.name) ? [] : fitToolList(allowed.filter(tool => PROTECTED_TOOLS.includes(tool.name)), toolSchemaProfile("gemini")!, () => {}) as ListedTool[];
    const listed = [...new ToolDirectory([]).listed({ server: server.name }) as ListedTool[], ...core];
    return { catalogSources: sources.map((source) => ({ server: source.server.name, record: source.record, sourceHash: source.tools ? fingerprint(catalogIdentity(source.tools)) : undefined })), server: server.name, scopeHash, catalogHash, sourceHash: tools ? fingerprint(catalogIdentity(tools)) : undefined, external, record, state: join(dir, `${fingerprint(server.name)}.selection.json`), listed, selected: [], refused: [] };
  });
  const budget = Math.min(55_000, options.budget ?? 55_000);
  const total = () => {
    const count = planned.reduce((n, m) => n + m.listed.length, 0);
    return planned.reduce((n, m) => n + definitionListBytes(m.listed.map((tool) => ({ ...tool, name: `mcp_${m.server}_${tool.name}` }))), 0) + (count ? count + 1 : 2);
  };
  if (total() > budget || planned.some((m) => m.listed.some((tool) => schemaBytes(tool.inputSchema) > 2000))) throw new Error(`Protected core plus discovery entrypoints exceed cap: require ${total()} bytes > ${budget}, or an individual schema exceeds 2000`);
  for (const m of planned.filter((m) => m.external)) for (const name of requested[m.server] ?? []) {
    const tool = sources.find((s) => s.server.name === m.server)?.tools?.find((tool) => tool.name === name);
    if (!tool || !allowsTool(turn.toolScope, { kind: "mcp", server: m.server, name })) continue;
    if (!/^[a-zA-Z0-9_.-]{1,200}$/.test(name)) { m.refused.push({ name, reason: "Original name is not a bounded action identity" }); continue; }
    const schema = semanticSchema(tool.inputSchema);
    const json = schemaBytes(schema) > 2000;
    const refuse = (reason: string) => m.refused.push({ name, reason });
    if (!object(tool.inputSchema)) { refuse("Original schema is not an object schema"); continue; }
    try { compileServerToolSchema(tool.inputSchema); } catch { refuse("Original schema cannot be fully validated"); continue; }
    if (json && env[JSON_ENV] !== "1") { refuse("Full semantic schema exceeds 2000 bytes; JSON transport is disabled"); continue; }
    if (!json && tool.inputSchema.type !== "object") { refuse("Original schema has no plain object root"); continue; }
    const alias = `${json ? "j" : "s"}_${fingerprint([m.server, name]).slice(0, 16)}`;
    const entry: ListedTool = { name: alias, description: `Selected ${name}.${json ? " Pass exact JSON object text in arguments_json; describe_tool supplies the original schema." : ""}`,
      inputSchema: json ? { type: "object", properties: { arguments_json: { type: "string", description: "Exact original action arguments as JSON object text." } }, required: ["arguments_json"], additionalProperties: false } : schema };
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(`mcp_${m.server}_${alias}`)) continue;
    m.listed.push(entry);
    if (total() > budget) { m.listed.pop(); refuse("Central catalog would exceed its byte cap"); continue; }
    m.selected.push({ alias, name, json, schema: tool.inputSchema });
  }
  const snapshot = join(dir, `${fingerprint(planned)}.catalog.json`);
  atomicMetadata(snapshot, { bytes: total(), manifests: planned });
  Object.defineProperty(turn, BINDING, { value: planned, enumerable: true, configurable: true });
  return sources.map(({ server }, i) => {
    const m = planned[i]!;
    const path = join(dir, `${fingerprint(m)}.manifest.json`); atomicMetadata(path, m);
    const upstreamEnv = Object.fromEntries(server.env.filter(({ name }) => !["OMB_TOOL_SCHEMA_PROFILE", "OMB_TOOL_LIST_SHARE", "OMB_TOOL_LIST_RECORD", "OMB_TOOL_DIRECTORY"].includes(name)).map(({ name, value }) => [name, value]));
    return { name: server.name, command: process.execPath, args: ["--experimental-strip-types", SPAWNED_PROXIES.mcpGate], env: [
      { name: "ELECTRON_RUN_AS_NODE", value: "1" }, { name: "OMB_GATE_BUDGET", value: "0" }, { name: "OMB_GATE_NAME", value: server.name },
      { name: "OMB_GATE_UPSTREAM", value: JSON.stringify({ command: server.command, args: server.args, env: upstreamEnv }) },
      { name: MANIFEST_ENV, value: path }, ...(turn.toolScope === undefined ? [] : [{ name: "OMB_GATE_TOOL_SCOPE", value: JSON.stringify(turn.toolScope) }]),
    ] };
  });
}
