// stdout is the MCP transport. Never log there.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowsTool, parseToolScope, type ToolScope } from "../shared/tool-scope.ts";

import { bridgedCallTarget, USE_TOOL } from "./drivers/agents-bridge.ts";
import { resolveCliSpawn } from "./env-path.ts";
import { APP_ONLY_REFUSAL, AppObserver, GATE_APPS_ENV, modelVisible, parseAppMount, withUiExtension } from "./mcp-app-observer.ts";
import { CALL_TOOL, DESCRIBE_TOOL, SEARCH_TOOL, ToolDirectory, directoryCallTarget, isDirectoryTool, searchesCatalog, type CatalogTool, type DirectoryResult } from "./mcp-directory.ts";
import { QUERY_TOOL, QUERY_TOOL_NAME, ResultStore, answerQuery, describeShape, exampleQuery } from "./mcp-shape.ts";
import { fitToolList } from "./mcp-tool-schema.ts";
import { type HeldResult, normalizeResultBudget, trimResultText, trimStructured } from "./mcp-trim.ts";
import { descendantsOf, signalTree, stopTree, type TreeProcess } from "./proc-descendants.ts";
import { killCliTree } from "./procs.ts";
import { readStdioLines } from "./stdio-lines.ts";
import { TOOL_SCHEMA_PROFILE_ENV, toolSchemaProfileFromEnv } from "./tool-schema-profile.ts";
import { TOOL_LIMIT_ENV, capToolListResult, toolLimitFromEnv } from "./tool-count-limit.ts";
import { TOOL_LIST_RECORD_ENV, TOOL_LIST_SHARE_ENV, recordToolList, toolsListResultForSessionShare } from "./tool-list-share.ts";
import { TEXT_ONLY_TOOLS_ENV, textOnlyToolsFromEnv, withoutResultImages } from "./mcp-text-only.ts";
import { MCP_CLOCK_ENV, noteToolsListed } from "./mcp-start-clock.ts";
import { LIST_CACHE_ENV, createListFront, listWaitFromEnv, secretValues } from "./mcp-list-front.ts";
import { limitCodeOutput, runMcpCode } from "./mcp-code-mode.ts";
import { CODE_TOOL, CODE_TOOL_NAME, codeToolReadOnly } from "./mcp-code-tool.ts";

type Json = Record<string, unknown>;

/** Codex imports env from one shared app-server environment: each mount names its own record, and only that name reaches argv. */
function gateEnvironment(): NodeJS.ProcessEnv {
  if (process.argv.length === 2) return process.env;
  try {
    const key = process.argv[3];
    if (process.argv.length !== 4 || process.argv[2] !== "--config-env" || !key || !/^OMB_GATE_CONFIG_[a-f0-9]{64}$/.test(key)) throw new Error();
    const value = JSON.parse(process.env[key] ?? "");
    if (!value || typeof value !== "object" || Array.isArray(value)
      || !["OMB_GATE_NAME", "OMB_GATE_UPSTREAM"].every(name => typeof value[name] === "string")
      || (typeof value.OMB_GATE_TOOL_SCOPE !== "string" && typeof value[GATE_APPS_ENV] !== "string" && typeof value.OMB_GATE_SEARCH !== "string" && value.OMB_GATE_CODE_MODE !== "1")
      || !Object.entries(value).every(([name, setting]) => GATE_ENV_KEYS.includes(name) && typeof setting === "string")) throw new Error();
    return value;
  } catch {
    process.stderr.write("mcp-gate: invalid private configuration\n"); process.exit(1);
  }
}
/** The gate's own settings never reach the upstream server's environment. */
const GATE_ENV_KEYS = ["OMB_GATE_NAME", "OMB_GATE_SPILL_DIR", "OMB_GATE_BUDGET", "OMB_GATE_UPSTREAM", "OMB_GATE_SPILL_HINT", "OMB_GATE_TOOL_SCOPE", "OMB_GATE_DIRECTORY",
  "OMB_GATE_SEARCH", "OMB_GATE_RECORD", "OMB_GATE_CODE_MODE", GATE_APPS_ENV];
const gateEnv = gateEnvironment();
const NAME = gateEnv.OMB_GATE_NAME || "mcp";
const CODE_MODE = gateEnv.OMB_GATE_CODE_MODE === "1";
const SPILL_DIR = gateEnv.OMB_GATE_SPILL_DIR || "";
const BUDGET = normalizeResultBudget(Number(gateEnv.OMB_GATE_BUDGET));
const SPILL_MAX_AGE_MS = 24 * 60 * 60_000;
const SPILL_HINT = gateEnv.OMB_GATE_SPILL_HINT === "1";
/** The gate serves a tool search over its upstream's tools: "auto" once they are too many to list, "always" when the turn's
 * tool menu left this server out. */
const SEARCH = gateEnv.OMB_GATE_SEARCH === "always" || gateEnv.OMB_GATE_SEARCH === "auto" ? gateEnv.OMB_GATE_SEARCH : undefined;
const RECORD = gateEnv.OMB_GATE_RECORD || undefined;
const DIRECTORY = gateEnv.OMB_GATE_DIRECTORY === "1" || SEARCH !== undefined;
const SCHEMA_PROFILE = toolSchemaProfileFromEnv(process.env);
const TOOL_LIMIT = toolLimitFromEnv(process.env);
/** Read from the process env, so the plain (non --config-env) mounts an ACP engine spawns carry it. */
const TEXT_ONLY_TOOLS = textOnlyToolsFromEnv(process.env);

function fail(message: string): never {
  process.stderr.write(`mcp-gate(${NAME}): ${message}\n`);
  process.exit(1);
}

function toolScope(): ToolScope | undefined {
  const raw = gateEnv.OMB_GATE_TOOL_SCOPE;
  if (raw === undefined) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { fail("invalid tool selection JSON"); }
  const parsed = parseToolScope(value);
  if (!parsed.ok || parsed.scope === undefined) fail("invalid tool selection; check the bot's Access settings");
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(NAME)) fail("invalid MCP server identity for tool selection");
  return parsed.scope;
}

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requestKey(id: unknown): string | undefined {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id))
    ? `${typeof id}:${id}` : undefined;
}

function rejectRequest(id: unknown, code: number, message: string): void {
  out(JSON.stringify({ jsonrpc: "2.0", id: requestKey(id) ? id : null, error: { code, message } }));
}

interface Upstream {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

function upstreamSpec(): Upstream {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gateEnv.OMB_GATE_UPSTREAM ?? "");
  } catch {
    fail("OMB_GATE_UPSTREAM is not valid JSON");
  }
  const spec = parsed as Upstream | null;
  if (!spec || typeof spec !== "object" || typeof spec.command !== "string" || !spec.command) {
    fail("OMB_GATE_UPSTREAM needs a command");
  }
  return spec;
}

function sweepSpill(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - SPILL_MAX_AGE_MS;
  for (const entry of entries) {
    try {
      const path = join(dir, entry);
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
    }
  }
}

let spilled = 0;
/** Whole results the model can query instead of re-reading: one gate, one MCP connection, one session. */
const store = new ResultStore();

/** Keep the parsed payload for query_result; only a JSON result can be queried, text is cut as before. */
function hold(tool: string, text: string): HeldResult | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const handle = store.put(tool, value, Buffer.byteLength(text, "utf8"));
  return { handle, shape: describeShape(value), example: exampleQuery(value) };
}

function spill(tool: string, text: string): string | undefined {
  if (!SPILL_DIR) return undefined;
  const safeTool = tool.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60) || "tool";
  const path = join(SPILL_DIR, `${Date.now()}-${process.pid}-${spilled++}-${safeTool}.json`);
  try {
    mkdirSync(SPILL_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  } catch (error) {
    process.stderr.write(`mcp-gate(${NAME}): could not save the full result: ${String(error)}\n`);
    return undefined;
  }
}

/** Object key order aside (a server may build the two copies differently); array order counts. */
function sameJson(text: string, value: unknown): boolean {
  try {
    return sameValue(JSON.parse(text), value, 0);
  } catch {
    return false;
  }
}

function sameValue(a: unknown, b: unknown, depth: number): boolean {
  if (a === b) return true;
  if (depth > 200 || !a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i], depth + 1));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key], depth + 1));
}

function trimCallResult(result: Json, tool: string): boolean {
  if (BUDGET === 0) return false;
  const content = result.content;
  if (!Array.isArray(content)) return false;

  const textBlocks = content.filter(
    (block): block is Json & { text: string } =>
      Boolean(block) && typeof block === "object" && (block as Json).type === "text" && typeof (block as Json).text === "string",
  );
  const total = textBlocks.reduce((sum, block) => sum + block.text.length, 0);
  if (!textBlocks.length || total <= BUDGET) return false;

  const path = spill(tool, textBlocks.map((block) => block.text).join("\n"));
  const held = textBlocks.length === 1 ? hold(tool, textBlocks[0]!.text) : undefined;
  const structuredIsText = textBlocks.length === 1 && Boolean(result.structuredContent) && typeof result.structuredContent === "object"
    && sameJson(textBlocks[0]!.text, result.structuredContent);
  let trimmed = false;
  let keptValue: unknown;
  let blocksLeft = textBlocks.filter((block) => block.text.length > 0).length;
  let omissionPending = blocksLeft > BUDGET;
  let remaining = BUDGET - Number(omissionPending);
  for (const block of textBlocks) {
    if (!block.text.length) continue;
    const share = Math.ceil(remaining / blocksLeft--);
    if (share === 0) { block.text = omissionPending ? "…" : ""; omissionPending = false; trimmed = true; continue; }
    const outcome = trimResultText({ text: block.text, budget: share, spillPath: path, spillHint: SPILL_HINT, toolName: tool, held });
    remaining -= outcome.text.length;
    if (!outcome.trimmed) continue;
    block.text = outcome.text;
    keptValue = outcome.value;
    trimmed = true;
  }

  // Claude Code prefers structuredContent over text, hiding the shaping note. Without an outputSchema,
  // omit it so the model sees the note; schema-declaring tools retain the structural trim.
  if (trimmed && !outputSchemas.get(tool)) {
    delete result.structuredContent;
  } else if (trimmed && result.structuredContent && typeof result.structuredContent === "object") {
    if (structuredIsText && keptValue && typeof keptValue === "object") {
      result.structuredContent = keptValue as Json;
    } else {
      const structured = trimStructured(result.structuredContent, BUDGET);
      if (structured) result.structuredContent = structured.value as Json;
    }
  }
  return trimmed;
}

// Validate before starting a process: corrupt policy must never become pass-through.
const scope = toolScope();
const observer = (() => {
  try {
    const mount = parseAppMount(gateEnv[GATE_APPS_ENV]);
    return mount ? new AppObserver(mount, { log: (line) => process.stderr.write(`mcp-gate(${NAME}): ${line}\n`) }) : undefined;
  } catch { return fail("invalid MCP apps configuration"); }
})();
const appOnly = new Set<string>();
const outputSchemas = new Map<string, boolean>();
const spec = upstreamSpec();
if (SPILL_DIR) sweepSpill(SPILL_DIR);

const childEnv: NodeJS.ProcessEnv = { ...process.env, ...spec.env };
for (const key of Object.keys(childEnv)) if (key.startsWith("OMB_GATE_")) delete childEnv[key];
// The gate fits and records the list; a relay behind it doing so too would record the fitted list as the full one.
delete childEnv[TOOL_LIST_SHARE_ENV];
delete childEnv[TOOL_LIST_RECORD_ENV];
delete childEnv[MCP_CLOCK_ENV];
delete childEnv[LIST_CACHE_ENV];
if (CODE_MODE) {
  delete childEnv[TOOL_LIMIT_ENV];
  delete childEnv[TOOL_SCHEMA_PROFILE_ENV];
  delete childEnv[TEXT_ONLY_TOOLS_ENV];
}

// CreateProcess cannot exec an npm .cmd shim or a node-shebang script, and a shell would re-interpret JSON argv.
const resolved = resolveCliSpawn(spec.command, spec.args ?? []);
const child = spawn(resolved.command, resolved.args, {
  stdio: ["pipe", "pipe", "pipe"],
  env: childEnv,
  shell: false,
  // a console app spawned from the desktop shell flashes a window otherwise
  ...(process.platform === "win32" ? { windowsHide: true } : {}),
});

// The real server must not outlive its gate: a launcher (npx, a shell) does not pass a signal on to what it started, so
// each process below the gate is signalled itself. On Windows only taskkill /T reaps a tree.
const END_OF_INPUT_GRACE_MS = 5_000;
const TREE_STOP_GRACE_MS = 1_500;
const tree: TreeProcess[] = [];
const captureTree = () => {
  if (!child.pid) return;
  const seen = new Set(tree.map((one) => `${one.pid}:${one.start}`));
  for (const one of descendantsOf(child.pid)) {
    if (!seen.has(`${one.pid}:${one.start}`)) tree.push(one);
  }
};
let stopping: Promise<void> | undefined;
const stopUpstream = (): Promise<void> => stopping ??= (async () => {
  captureTree();
  if (process.platform === "win32") {
    await killCliTree(child, TREE_STOP_GRACE_MS);
    return;
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await stopTree(tree, TREE_STOP_GRACE_MS);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
})();
const leave = (code: number) => void stopUpstream().finally(() => process.exit(code));
process.on("SIGTERM", () => leave(0));
process.on("SIGINT", () => leave(0));
process.on("exit", () => {
  if (stopping) return;
  if (process.platform === "win32") void killCliTree(child);
  else {
    captureTree();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    signalTree(tree, "SIGTERM");
  }
});

child.on("error", (error) => {
  process.stderr.write(`mcp-gate(${NAME}): could not start ${resolved.command}: ${String(error)}\n`);
  front.ended();
  process.exit(1);
});
child.stderr.pipe(process.stderr);

type Pending =
  | { kind: "call"; tool: string; trim: boolean; params?: Json }
  | { kind: "list" | "other" }
  | { kind: "page"; id: unknown; tools: unknown[]; pages: number }
  | { kind: "initialize"; original?: string };
const MAX_PAGES = 100;
let catalog: ToolDirectory | undefined;
/** Once searched, always searched: the engine was handed call_tool, and a tool it found must stay reachable. */
let searching = false;
let ownRequests = 0;
const codeCatalog = new Map<string, CatalogTool>();
const codePending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
const codeRuns = new Map<string, AbortController>();
const codeLists = new Map<string, number>();
let codeGeneration = 0;

async function codeCall(tool: string, args: unknown, signal: AbortSignal): Promise<unknown> {
  if (BUDGET > 0 && tool === QUERY_TOOL_NAME) {
    const result = answerQuery(store, args, Number.MAX_SAFE_INTEGER);
    if (result.isError) throw new Error(result.content[0]!.text);
    return result;
  }
  const info = codeCatalog.get(tool);
  if (!info || !codeToolReadOnly(info) || appOnly.has(tool) || (NAME === "agents" && tool === USE_TOOL)) throw new Error("This tool requires approval; call it directly.");
  if (scope && !allowsTool(scope, { kind: "mcp", server: NAME, name: tool }, args ?? {})) throw new Error("Tool selection excludes this tool");
  if (!isRecord(args)) throw new Error("Tool arguments must be an object");
  if (signal.aborted) throw new Error("Tool call cancelled");
  const id = `omb-code-${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const key = requestKey(id)!;
    const abort = () => {
      codePending.set(key, { resolve: () => {}, reject: () => {} });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`);
      reject(new Error("Tool call cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    codePending.set(key, {
      resolve: value => { signal.removeEventListener("abort", abort); resolve(value); },
      reject: error => { signal.removeEventListener("abort", abort); reject(error); },
    });
    fromClient(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }));
  });
}

async function runCode(id: unknown, args: unknown, controller: AbortController): Promise<void> {
  try {
    if (!isRecord(args) || typeof args.code !== "string") return rejectRequest(id, -32602, "Code must be a string");
    const result = await runMcpCode(args.code, {
      listServers: async () => [NAME],
      searchTools: async query => [...codeCatalog.values()].filter(tool => `${tool.name} ${String(tool.description ?? "")}`.toLowerCase().includes(query.toLowerCase())),
      callTool: async (server, tool, input, signal) => {
        if (server !== NAME) throw new Error("Server is not available");
        return codeCall(tool, input, signal);
      },
    }, { signal: controller.signal });
    respond(id, { content: [{ type: "text", text: limitCodeOutput(result.output + (result.truncated ? "\n[truncated]" : "")) }] });
  } catch (error) {
    respond(id, { content: [{ type: "text", text: limitCodeOutput(error instanceof Error ? error.message : String(error)) }], isError: true });
  } finally {
    codeRuns.delete(requestKey(id)!);
  }
}

function respond(id: unknown, result: DirectoryResult): void {
  out(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

/** A call to the gate's own search, answered here; a call_tool it can run becomes that tool's own call, as a line to send. */
function searched(message: Json, params: Json): string | undefined {
  if (!catalog) { rejectRequest(message.id, -32603, "The tool list has not been read yet"); return undefined; }
  if (params.name === SEARCH_TOOL) { const tools = catalog; void tools.search(params.arguments).then((result) => respond(message.id, result)); return undefined; }
  if (params.name === DESCRIBE_TOOL) { respond(message.id, catalog.describe(params.arguments)); return undefined; }
  const call = catalog.call(params.arguments);
  if ("answer" in call) { respond(message.id, call.answer); return undefined; }
  return JSON.stringify({ ...message, params: { ...params, name: call.name, arguments: call.arguments } });
}

function callTarget(name: string, args: unknown): string | undefined {
  return DIRECTORY ? directoryCallTarget(name, args) : name;
}
/** JSON-RPC string and numeric IDs are separate, even when their text is equal. */
const pending = new Map<string, Pending>();

function fromClient(line: string) {
  let message: Json | undefined;
  if (line.trim()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) message = parsed;
    } catch {
      if (scope) return rejectRequest(null, -32700, "Invalid JSON-RPC frame");
    }
    if (scope && (!message || message.jsonrpc !== "2.0")) return rejectRequest(message?.id, -32600, "Invalid JSON-RPC frame");
  }
  const id = requestKey(message?.id);
  const params = isRecord(message?.params) ? message.params : undefined;
  if (CODE_MODE && message?.method === "notifications/cancelled" && params) {
    const key = requestKey(params.requestId);
    if (key && codeRuns.has(key)) { codeRuns.get(key)!.abort(); return; }
  }
  if (CODE_MODE && message?.method === "tools/call" && params?.name === CODE_TOOL_NAME && id) {
    if (pending.has(id) || codeRuns.has(id)) return rejectRequest(message.id, -32600, "Duplicate request ID");
    const controller = new AbortController();
    codeRuns.set(id, controller);
    void runCode(message.id, params.arguments, controller);
    return;
  }
  if (id && typeof message?.method === "string" && codeRuns.has(id)) return rejectRequest(message.id, -32600, "Duplicate request ID");
  if (CODE_MODE && message?.method === "tools/list" && id) {
    if (params?.cursor === undefined) { codeGeneration++; codeCatalog.clear(); }
    codeLists.set(id, codeGeneration);
  }
  // The gate's own read-only tool: it reads a held result and never reaches upstream, so no selection or app rule applies.
  if (BUDGET > 0 && message?.method === "tools/call" && params?.name === QUERY_TOOL_NAME) {
    if (!id) return;
    out(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answerQuery(store, params.arguments, BUDGET) }));
    return;
  }
  if (scope && message?.method === "tools/call") {
    if (!id || typeof params?.name !== "string"
      || (params.arguments !== undefined && !isRecord(params.arguments))) {
      return rejectRequest(message.id, -32602, "Invalid tool call");
    }
    // Security: should a bridged agents server answer here, use_tool is also judged by the tool it names. Each target
    // is judged with its own arguments, which say which action of an agents action tool runs.
    const inner = isRecord(params.arguments) ? params.arguments.arguments : undefined;
    const called = callTarget(params.name, params.arguments);
    const targets: Array<[string | undefined, unknown]> = [[called, called === params.name ? params.arguments : inner],
      ...(NAME === "agents" ? [[bridgedCallTarget(params.name, params.arguments), inner] as [string | undefined, unknown]] : [])];
    if (targets.some(([target, args]) => target !== undefined && !allowsTool(scope, { kind: "mcp", server: NAME, name: target }, args ?? {}))) {
      return rejectRequest(message.id, -32602, "Tool selection excludes this tool. Check the bot's Access settings.");
    }
  }
  if (message?.method === "tools/call" && typeof params?.name === "string") {
    const target = callTarget(params.name, params.arguments);
    if (target !== undefined && appOnly.has(target)) return rejectRequest(message.id, -32602, APP_ONLY_REFUSAL);
  }
  if (scope && message?.method === "tools/list" && !id) {
    return rejectRequest(message.id, -32600, "Tool listing needs a request ID");
  }
  if (SEARCH && id && message?.method === "tools/call" && params && typeof params.name === "string" && isDirectoryTool(params.name)
    && !(catalog?.has(params.name) && !searching)) {
    if (scope && pending.has(id)) fail("duplicate request ID on a restricted connection");
    if (params.name !== CALL_TOOL) return void searched(message!, params);
    const forwarded = searched(message!, params);
    if (forwarded === undefined) return;
    const tool = (JSON.parse(forwarded) as { params: { name: string } }).params.name;
    pending.set(id, { kind: "call", tool, trim: true, ...(observer ? { params: JSON.parse(forwarded).params } : {}) });
    child.stdin.write(`${forwarded}\n`);
    return;
  }
  if (id && typeof message?.method === "string") {
    if (scope && pending.has(id)) fail("duplicate request ID on a restricted connection");
    if (message.method === "tools/call") {
      const name = typeof params?.name === "string" ? params.name : "tool";
      const target = callTarget(name, params?.arguments);
      pending.set(id, { kind: "call", tool: target ?? name, trim: target !== undefined && !codePending.has(id), ...(observer && params ? { params } : {}) });
    } else if (message.method === "initialize" && observer) {
      if (observer.mount.extension) {
        pending.set(id, { kind: "initialize", original: line });
        return child.stdin.write(`${JSON.stringify({ ...message, params: withUiExtension(message.params) })}\n`);
      }
      pending.set(id, { kind: "initialize" });
    } else if (message.method === "tools/list" || scope) {
      pending.set(id, { kind: message.method === "tools/list" ? "list" : "other" });
    }
  }
  child.stdin.write(`${line}\n`);
}
// Claude's mounts of slow servers answer the CLI from the server's last answers while it starts (mcp-list-front.ts); an
// MCP app's view needs the live handshake, so those always wait for it.
const front = createListFront({ file: observer ? undefined : process.env[LIST_CACHE_ENV], label: "This tool server", waitMs: listWaitFromEnv(),
  toClient: (line) => process.stdout.write(`${line}\n`), toServer: fromClient, onListed: () => noteToolsListed(NAME),
  secrets: secretValues({ ...process.env, ...spec.env, OMB_GATE_UPSTREAM: gateEnv.OMB_GATE_UPSTREAM }) });
function out(line: string): void { front.fromServer(line); }
readStdioLines(process.stdin, (line) => front.fromClient(line));
process.stdin.on("end", () => {
  child.stdin.end();
  captureTree();
  setTimeout(() => leave(0), END_OF_INPUT_GRACE_MS);
});

readStdioLines(child.stdout, (line) => {
  if (!line.trim()) return;
  let message: Json | undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed)) message = parsed;
  } catch {
    if (scope) fail("unreadable upstream frame on a restricted connection");
  }
  if (!message || (scope && message.jsonrpc !== "2.0")) {
    if (scope) fail("invalid upstream frame on a restricted connection");
    out(line);
    return;
  }
  if (CODE_MODE && message.method === "notifications/tools/list_changed") { codeGeneration++; codeCatalog.clear(); }
  const id = typeof message.method === "string" ? undefined : requestKey(message.id);
  const listGeneration = id === undefined ? undefined : codeLists.get(id);
  if (id !== undefined) codeLists.delete(id);
  let request = id === undefined ? undefined : pending.get(id);
  if (scope && id !== undefined && !request) fail("unrequested upstream response on a restricted connection");
  if (request?.kind === "initialize" && request.original && message.error !== undefined && id !== undefined) {
    pending.set(id, { kind: "initialize" });
    process.stderr.write(`mcp-gate(${NAME}): the server refused the MCP Apps extension; connecting without it\n`);
    child.stdin.write(`${request.original}\n`);
    return;
  }
  if (id !== undefined) pending.delete(id);
  if (SEARCH && (request?.kind === "list" || request?.kind === "page") && message.error === undefined && isRecord(message.result) && Array.isArray(message.result.tools)) {
    const { tools, nextCursor, ...rest } = message.result;
    const collected = request.kind === "page" ? [...request.tools, ...tools] : tools;
    const pages = request.kind === "page" ? request.pages + 1 : 1;
    if (typeof nextCursor === "string" && nextCursor && pages < MAX_PAGES) {
      const own = `omb-search-${ownRequests++}`;
      if (listGeneration !== undefined) codeLists.set(requestKey(own)!, listGeneration);
      pending.set(requestKey(own)!, { kind: "page", id: request.kind === "page" ? request.id : message.id, tools: collected, pages });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: own, method: "tools/list", params: { cursor: nextCursor } })}\n`);
      return;
    }
    message = { ...message, id: request.kind === "page" ? request.id : message.id, result: { ...rest, tools: collected } };
    request = { kind: "list" };
  }
  const result = message.result;
  if (request?.kind === "initialize") observer?.initialized(result);
  // A tool only an MCP app's view may call is never listed to the model, and a call to it is refused.
  if (request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    observer?.listed(result);
    for (const tool of result.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string") continue;
      outputSchemas.set(tool.name, tool.outputSchema !== undefined);
      if (modelVisible(tool)) appOnly.delete(tool.name);
      else appOnly.add(tool.name);
    }
    result.tools = result.tools.filter(modelVisible);
  }
  if (scope && request?.kind === "list" && message.error === undefined) {
    if (!isRecord(result) || !Array.isArray(result.tools)
      || !result.tools.every((tool: unknown) => isRecord(tool) && typeof tool.name === "string" && tool.name.trim().length > 0)
      || (result.nextCursor !== undefined && typeof result.nextCursor !== "string")) {
      return rejectRequest(message.id, -32603, "Invalid tool catalog on a restricted connection");
    }
    result.tools = result.tools.filter((tool: Json) => (DIRECTORY && isDirectoryTool(tool.name))
      || allowsTool(scope, { kind: "mcp", server: NAME, name: tool.name as string }));
  }
  if (CODE_MODE && listGeneration === codeGeneration && request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    for (const tool of result.tools) if (isRecord(tool) && typeof tool.name === "string" && tool.name !== CODE_TOOL_NAME) codeCatalog.set(tool.name, tool as CatalogTool);
    if (BUDGET > 0) codeCatalog.set(QUERY_TOOL_NAME, { ...QUERY_TOOL, annotations: { readOnlyHint: true } });
  }
  if (SEARCH && request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    const tools = result.tools.filter((tool: unknown): tool is CatalogTool => isRecord(tool) && typeof tool.name === "string" && tool.name.trim().length > 0);
    if (RECORD) recordToolList(RECORD, tools);
    catalog = new ToolDirectory(tools);
    searching ||= SEARCH === "always" || searchesCatalog(tools);
    result.tools = searching ? catalog.listed({ server: NAME }) : [...catalog.tools];
  }
  if (SCHEMA_PROFILE && request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    result.tools = fitToolList(result.tools, SCHEMA_PROFILE, (note) => process.stderr.write(`mcp-gate(${NAME}): ${note}\n`));
  }
  if (BUDGET > 0 && request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    const tools = result.tools.filter((tool: unknown) => !isRecord(tool) || tool.name !== QUERY_TOOL_NAME);
    if (result.nextCursor === undefined) tools.push(QUERY_TOOL);
    result.tools = tools;
  }
  if (CODE_MODE && request?.kind === "list" && message.error === undefined && isRecord(result) && Array.isArray(result.tools)) {
    result.tools = [...result.tools.filter((tool: unknown) => !isRecord(tool) || tool.name !== CODE_TOOL_NAME), CODE_TOOL];
  }
  if (TOOL_LIMIT !== undefined && request?.kind === "list" && message.error === undefined && isRecord(result)) {
    message.result = capToolListResult(result, TOOL_LIMIT, (note) => process.stderr.write(`mcp-gate(${NAME}): ${note}\n`));
  }
  if (request?.kind === "list" && message.error === undefined) {
    message.result = toolsListResultForSessionShare(message.result, process.env, (note) => process.stderr.write(`mcp-gate(${NAME}): ${note}\n`));
  }
  if (request?.kind === "call" && observer && message.error === undefined) observer.returned(request.params, result);
  if (TEXT_ONLY_TOOLS && request?.kind === "call" && !codePending.has(id ?? "") && message.error === undefined && isRecord(result) && withoutResultImages(result)) {
    process.stderr.write(`mcp-gate(${NAME}): replaced an image in ${request.tool}'s result with a note: this model reads text only\n`);
  }
  if (request?.kind === "call" && request.trim && isRecord(result)) {
    try {
      if (trimCallResult(result, request.tool)) {
        process.stderr.write(`mcp-gate(${NAME}): trimmed ${request.tool} to ${BUDGET} chars\n`);
      }
    } catch (error) {
      process.stderr.write(`mcp-gate(${NAME}): could not trim ${request.tool}: ${String(error)}\n`);
      out(line);
      return;
    }
  }
  if (id && codePending.has(id)) {
    const waiting = codePending.get(id)!;
    codePending.delete(id);
    if (message.error !== undefined) waiting.reject(new Error(isRecord(message.error) && typeof message.error.message === "string" ? message.error.message : "Tool call failed"));
    else if (isRecord(message.result) && message.result.isError === true) waiting.reject(new Error(JSON.stringify(message.result)));
    else waiting.resolve(message.result);
    return;
  }
  out(JSON.stringify(message));
  if (request?.kind === "list") noteToolsListed(NAME);
});

child.on("exit", (code, signal) => { front.ended(); leave(code ?? (signal ? 1 : 0)); });
