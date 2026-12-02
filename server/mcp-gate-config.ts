import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseToolScope, type ToolScope } from "../shared/tool-scope.ts";

import { DATA_DIR } from "./config.ts";
import type { SendTurnInput } from "./contracts.ts";
import { unbridgedServer } from "./drivers/agents-bridge.ts";
import { GATE_APPS_ENV, REMOTE_MCP_APPS_ENV, type AppMount } from "./mcp-app-observer.ts";
import { DEFAULT_RESULT_BUDGET, QUERY_TOOL_NAME } from "./mcp-trim.ts";
import { REMOTE_MCP_CONFIG_ENV, REMOTE_MCP_AUTH_FILE_ENV, remoteMcpSpec } from "./mcp-http.ts";
import { mcpAuthBotFolder as authBotFolder, mcpAuthFile as authFile, mcpAuthServerFolder as authServerFolder, writeMcpAuthorization } from "./mcp-auth-files.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { TOOL_SCHEMA_PROFILE_ENV, type ToolSchemaProfileId } from "./tool-schema-profile.ts";

export type { AppMount } from "./mcp-app-observer.ts";

export function appMountFor(name: string, turn: Pick<SendTurnInput, "integrations">): AppMount | undefined {
  const app = turn.integrations?.mcpApps?.[name];
  const agents = turn.integrations?.agents?.env;
  if (!app || !Object.hasOwn(turn.integrations?.custom ?? {}, name)) return undefined;
  if (!agents?.OMB_HARNESS_URL || !agents.OMB_COMMS_TOKEN) return undefined;
  return { server: name, harnessUrl: agents.OMB_HARNESS_URL, token: agents.OMB_COMMS_TOKEN, extension: app.extension };
}

/** `OMB_MCP_RESULT_BUDGET=0` mounts bot servers directly, for a bot that needs whole payloads. */
export function resultBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OMB_MCP_RESULT_BUDGET;
  if (raw === undefined || raw === "") return DEFAULT_RESULT_BUDGET;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_RESULT_BUDGET;
}

/** A bot-owned server's own `resultBudget` (0 = never trim), else the app-wide one. */
export function serverResultBudget(
  name: string,
  perServer: Readonly<Record<string, number>> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const own = perServer && Object.hasOwn(perServer, name) ? perServer[name] : undefined;
  if (typeof own === "number" && Number.isFinite(own) && own >= 0) return Math.floor(own);
  return resultBudget(env);
}

export function hasOwnResultBudget(name: string, perServer: Readonly<Record<string, number>> | undefined): boolean {
  const own = perServer && Object.hasOwn(perServer, name) ? perServer[name] : undefined;
  return typeof own === "number" && Number.isFinite(own) && own >= 1;
}

/** A URL server keeps its native connection (and Claude Code's tool search) unless it has a limit of its own, which must then hold. */
export function customServerGate(
  name: string,
  owned: boolean,
  perServer: Readonly<Record<string, number>> | undefined,
  env?: NodeJS.ProcessEnv,
): { budget: number; gateRemote: boolean } {
  return {
    budget: owned ? serverResultBudget(name, perServer, env) : 0,
    gateRemote: owned && hasOwnResultBudget(name, perServer),
  };
}

/** Claude Code keeps an MCP result in the thread up to MAX_MCP_OUTPUT_TOKENS (25k by default) and saves a bigger one whole to
 * a file the bot reads in parts. Above the browser's 32k-character budget (about 8k tokens), so harness results stay inline. */
export const UNGATED_MCP_OUTPUT_TOKENS = 10_000;

/** A bot server the gate leaves untrimmed (a URL server keeps its native connection) has the CLI save big results to a file
 * instead of filling the thread. The limit is process-wide, so it stays unset when any untrimmed server asks for whole
 * payloads (a limit of 0), and an explicit MAX_MCP_OUTPUT_TOKENS (the process's or the bot settings file's) wins. */
export function limitUngatedOutput(
  env: NodeJS.ProcessEnv,
  mounted: Readonly<Record<string, unknown>>,
  owned: Iterable<string>,
  perServer: Readonly<Record<string, number>> | undefined,
  configured?: unknown,
): void {
  if (env.MAX_MCP_OUTPUT_TOKENS || configured !== undefined) return;
  let untrimmed = false;
  for (const name of owned) {
    const server = Object.hasOwn(mounted, name) ? mounted[name] as { env?: Record<string, string> } | undefined : undefined;
    if (!server) continue;
    // A gate trims on its own budget; one set to 0 passes whole payloads through, so it needs the limit unset too.
    const gateBudget = server.env?.OMB_GATE_BUDGET;
    if (gateBudget !== undefined) {
      if (Number(gateBudget) <= 0) return;
      continue;
    }
    if (serverResultBudget(name, perServer, env) <= 0) return;
    untrimmed = true;
  }
  if (untrimmed) env.MAX_MCP_OUTPUT_TOKENS = String(UNGATED_MCP_OUTPUT_TOKENS);
}

export function spillDir(threadId: string): string {
  return join(DATA_DIR, "tool-results", threadId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80) || "thread");
}

export interface StdioServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

/** Some engines start MCP children with a bare environment (Codex keeps a handful of names), so these travel in the descriptor. */
const NETWORK_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Node's env proxy, unlike curl, does not exempt loopback, and matches an IPv6 host only bracketed ("[::1]"). */
const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** On Node 24, fetch through an env proxy (NODE_USE_ENV_PROXY) hangs on a plain http:// request, ignoring its AbortSignal,
 * so for an http:// server the switch is "0" and the proxy sends the request to HTTP_PROXY itself. */
function networkEnv(source: NodeJS.ProcessEnv | Record<string, string | undefined>, url: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of NETWORK_ENV) if (source[name]) env[name] = source[name];
  if (new URL(url).protocol !== "https:") {
    if (source.NODE_USE_ENV_PROXY || PROXY_ENV.some((name) => env[name])) env.NODE_USE_ENV_PROXY = "0";
  } else if (PROXY_ENV.some((name) => env[name])) {
    env.NODE_USE_ENV_PROXY = source.NODE_USE_ENV_PROXY || "1";
    const bypass = [env.no_proxy, env.NO_PROXY].flatMap((list) => (list ?? "").split(",")).map((entry) => entry.trim()).filter(Boolean);
    const merged = [...new Set([...bypass, ...LOOPBACK])].join(",");
    env.NO_PROXY = merged;
    env.no_proxy = merged;
  }
  return env;
}

export interface StdioServerOptions {
  nodeEnv?: Record<string, string>;
  execPath?: string;
  sourceEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  directory?: { name: string; toolScope?: ToolScope };
  configEnvName?: string;
  apps?: AppMount;
  /** The conversation and server name a remote proxy belongs to, so the proxy reads the current Authorization per
   * request (issue #4196): the app rewrites the file each turn, and the engine's open session picks the new token up. */
  auth?: { threadId: string; botId?: string; name: string; owner?: string; current?: () => boolean; dataDir?: string };
}

/** One owner's Authorization folder in a conversation: a box binds only the owner folders its turn uses. */
export function mcpAuthServerDir(threadId: string, botId: string | undefined, owner: string, name: string): string {
  return authServerFolder(DATA_DIR, botId, threadId, owner, name);
}

export function mcpAuthBotDir(botId?: string): string {
  return authBotFolder(DATA_DIR, botId);
}

function envValue(env: unknown, name: string): string | undefined {
  if (Array.isArray(env)) {
    const pair = env.find((item) => (item as { name?: unknown })?.name === name);
    return typeof (pair as { value?: unknown })?.value === "string" ? (pair as { value: string }).value : undefined;
  }
  if (!env || typeof env !== "object") return undefined;
  const value = (env as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

function authFileOf(server: unknown): string | undefined {
  if (!server || typeof server !== "object") return undefined;
  const env = (server as { env?: unknown }).env;
  const direct = envValue(env, REMOTE_MCP_AUTH_FILE_ENV);
  if (direct) return direct;
  const upstream = envValue(env, "OMB_GATE_UPSTREAM");
  if (!upstream) return undefined;
  try {
    return envValue((JSON.parse(upstream) as { env?: unknown }).env, REMOTE_MCP_AUTH_FILE_ENV);
  } catch {
    return undefined;
  }
}

/** The Authorization folders a box binds read-only for the servers this turn actually runs: one folder per proxied server
 * (issue #4196), so a tool scope that excludes a server never binds its bearer, and an atomic rewrite inside a bound
 * folder stays visible. */
export function mcpAuthRo(built: Record<string, unknown> | readonly unknown[]): string[] | undefined {
  const folders = new Set<string>();
  for (const server of Array.isArray(built) ? built : Object.values(built)) {
    const file = authFileOf(server);
    if (file) folders.add(dirname(file));
  }
  if (!folders.size) return undefined;
  for (const folder of folders) mkdirSync(folder, { recursive: true, mode: 0o700 });
  return [...folders];
}

export function mcpStdioServer(server: unknown, options: StdioServerOptions = {}): StdioServer | null {
  if (!server || typeof server !== "object" || Array.isArray(server)) return null;
  const spec = server as StdioServer;
  if (typeof spec.command === "string" && spec.command) return spec;
  const remote = remoteMcpSpec(server);
  if (!remote) return null;
  if (options.configEnvName !== undefined && !REMOTE_MCP_CONFIG_ENV.test(options.configEnvName)) {
    throw new Error("Invalid private MCP proxy configuration.");
  }
  let directory: string | undefined;
  if (options.directory) {
    const scope = parseToolScope(options.directory.toolScope);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(options.directory.name) || !scope.ok) throw new Error("Invalid MCP tool search configuration.");
    directory = JSON.stringify({ name: options.directory.name, ...(scope.scope ? { toolScope: scope.scope } : {}) });
  }
  const settings: Record<string, string> = {
    OMB_REMOTE_MCP_SERVER: JSON.stringify(remote),
    ...(directory ? { OMB_REMOTE_MCP_DIRECTORY: directory } : {}),
    ...(options.apps ? { [REMOTE_MCP_APPS_ENV]: JSON.stringify(options.apps) } : {}),
  };
  if (options.auth) {
    const file = authFile(options.auth.dataDir ?? DATA_DIR, options.auth.botId, options.auth.threadId, options.auth.name, options.auth.owner);
    writeMcpAuthorization(file, Object.entries(remote.headers).find(([key]) => key.toLowerCase() === "authorization")?.[1], options.auth.current);
    settings[REMOTE_MCP_AUTH_FILE_ENV] = file;
  }
  return {
    command: options.execPath ?? process.execPath,
    args: [SPAWNED_PROXIES.mcpRemote, ...(options.configEnvName ? ["--config-env", options.configEnvName] : [])],
    env: {
      ...options.nodeEnv,
      ...networkEnv(options.sourceEnv ?? process.env, remote.url),
      ...(options.configEnvName ? { [options.configEnvName]: JSON.stringify(settings) } : settings),
    },
  };
}

/** The upstream spec travels in the gate's env, inside the 0600 MCP config: credentials must never reach argv, where `ps` shows them. */
export function gateServer(input: {
  name: string;
  server: unknown;
  threadId: string;
  botId?: string;
  budget: number;
  toolScope?: ToolScope;
  nodeEnv?: Record<string, string>;
  execPath?: string;
  configEnvName?: string;
  directory?: boolean;
  sourceEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  gateRemote?: boolean;
  authOwner?: string;
  authCurrent?: () => boolean;
  authDataDir?: string;
  apps?: AppMount;
  /** The engine's provider limits each listed tool schema, so the gate fits them to its profile. */
  schemaProfile?: ToolSchemaProfileId;
  /** The engine's provider limits how many tools a request carries: the gate lists at most OMB_TOOL_LIMIT of them. */
  limitsTools?: boolean;
}): { command: string; args: string[]; env: Record<string, string> } | null {
  const { name, server, budget, apps, schemaProfile, limitsTools } = input;
  const parsed = parseToolScope(input.toolScope);
  if (!parsed.ok) throw new Error(parsed.error);
  const scoped = parsed.scope !== undefined;
  const remote = remoteMcpSpec(server) !== undefined;
  if (budget <= 0 && !scoped && !apps && !schemaProfile && !limitsTools) return null;
  const directory = input.directory === true && remote;
  const proxyOptions = {
    nodeEnv: input.nodeEnv,
    execPath: input.execPath,
    sourceEnv: input.sourceEnv,
    ...(directory ? { directory: { name, ...(scoped ? { toolScope: parsed.scope } : {}) } } : {}),
    ...(apps && remote ? { apps } : {}),
    ...(remote ? { auth: { threadId: input.threadId, ...(input.botId ? { botId: input.botId } : {}), name, owner: input.authOwner ?? "local", ...(input.authCurrent ? { current: input.authCurrent } : {}), ...(input.authDataDir ? { dataDir: input.authDataDir } : {}) } } : {}),
  };
  if (!scoped && remote && !(input.gateRemote === true && budget > 0)) {
    if (!apps && !limitsTools) return null;
    const proxy = mcpStdioServer(server, proxyOptions);
    return proxy ? { command: proxy.command, args: proxy.args ?? [], env: proxy.env ?? {} } : null;
  }
  const spec = mcpStdioServer(server, proxyOptions);
  if (!spec) {
    if (scoped) throw new Error("Tool selection requires a supported MCP server.");
    return null;
  }
  // Security: a selection matches the name in the call, so behind one the agents server is never bridged,
  // whatever the turn decided earlier.
  const upstream = scoped && name === "agents" ? unbridgedServer(spec) : spec;
  const env = {
    OMB_GATE_NAME: name,
    OMB_GATE_UPSTREAM: JSON.stringify({ command: upstream.command, args: upstream.args ?? [], env: upstream.env ?? {} }),
    OMB_GATE_SPILL_DIR: spillDir(input.threadId),
    OMB_GATE_BUDGET: String(budget),
    ...(scoped ? { OMB_GATE_TOOL_SCOPE: JSON.stringify(parsed.scope) } : {}),
    ...(directory ? { OMB_GATE_DIRECTORY: "1" } : {}),
    ...(apps && !remote ? { [GATE_APPS_ENV]: JSON.stringify(apps) } : {}),
  };
  if (input.configEnvName && ((!scoped && !(apps && !remote)) || !/^OMB_GATE_CONFIG_[a-f0-9]{64}$/.test(input.configEnvName))) {
    throw new Error("Invalid private MCP gate configuration.");
  }
  return {
    command: input.execPath ?? process.execPath,
    args: [SPAWNED_PROXIES.mcpGate, ...(input.configEnvName ? ["--config-env", input.configEnvName] : [])],
    env: {
      ...input.nodeEnv,
      ...(schemaProfile ? { [TOOL_SCHEMA_PROFILE_ENV]: schemaProfile } : {}),
      ...(input.configEnvName ? { [input.configEnvName]: JSON.stringify(env) } : env),
    },
  };
}

/** `mcp__<server>__query_result` for each mount that is a trimming gate, which lists its own read-only query over held
 * results (mcp-shape.ts). It reads nothing the server has not already returned, so an engine may pre-allow it while the
 * server's own tools still ask. A mount that replaced a gate (a harness server shadowing a project one) has none. */
export function gateQueryTools(servers: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(servers).flatMap(([name, spec]) => {
    const { args, env } = (spec ?? {}) as { args?: unknown; env?: Record<string, string> };
    if (!Array.isArray(args) || args[0] !== SPAWNED_PROXIES.mcpGate) return [];
    let config: Record<string, unknown> | undefined = env;
    if (args[1] === "--config-env") try { config = JSON.parse(env?.[String(args[2])] ?? "{}"); } catch { return []; }
    return Number(config?.OMB_GATE_BUDGET) > 0 ? [`mcp__${name}__${QUERY_TOOL_NAME}`] : [];
  });
}
