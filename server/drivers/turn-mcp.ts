import { allowsTool } from "../../shared/tool-scope.ts";
import { captureMounts, CAPTURE_TURN, type CaptureTurn } from "../discovery-capture.ts";
import { ownServerToolList } from "./own-mcp-session-budget.ts";
import { boundaryEnabled, planBoundary } from "../discovery-boundary.ts";
import { externalToolDiscoveryEnabled, externalDiscoveryServers, TOOL_DIRECTORY_ENV } from "./external-tool-discovery.ts";
// The stdio MCP servers a turn hands an agent (harness proxies and the person's own), shared by the ACP
// family and Muse Code so the owner's tool selection applies alike.
import type { SendTurnInput } from "../contracts.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { TEXT_ONLY_TOOLS_ENV } from "../mcp-text-only.ts";
import { appMountFor, gateServer, mcpStdioServer, type AppMount } from "../mcp-gate-config.ts";
import { AGENTS_ENV_HEADER, OWN_MCP_HTTP_PATH, TOOL_SHARE_HEADER } from "../routes/own-mcp-http-path.ts";
import { toolListShare } from "../tool-list-budget.ts";
import { TOOL_SCHEMA_PROFILE_ENV, toolSchemaProfileFor, type ToolSchemaProfileId } from "../tool-schema-profile.ts";
import { AGENTS_MCP_ENV } from "./agents-mcp-env.ts";
import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { shareToolBudget, TOOL_LIMIT_ENV, TOOL_LIMIT_HEADER } from "../tool-count-limit.ts";
import { agentsToolList } from "./agents-mcp.ts";

export interface TurnStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** URL servers always go through OpenMausBot's remote proxy: agents' own MCP clients add capability
 * fields strict servers refuse. Under a schema profile OpenMausBot fits every tool list: its own proxies and gates read
 * the profile, and the person's stdio servers go through a gate. */
export function turnStdioMcpServers(turn: SendTurnInput, options: { schemaProfile?: ToolSchemaProfileId; toolBudget?: number } = {}): TurnStdioMcpServer[] {
  const { schemaProfile, toolBudget } = options;
  const servers: TurnStdioMcpServer[] = [];
  const observedCommands = new Map<string, AppMount>();
  const add = (name: string, server: { command: string; args: string[]; env?: Record<string, string> } | undefined) => {
    if (server) servers.push({ name, command: server.command, args: server.args, env: server.env ?? {} });
  };
  add("agents", turn.integrations?.agents);
  add("browser", turn.integrations?.browser);
  add("data", turn.integrations?.data);
  add("email", turn.integrations?.email);
  add("device", turn.integrations?.device);
  // Cua connections expose Cua Driver's own MCP server; a cloud turn runs on its boat, so none is mounted.
  add("computer", turn.integrations?.localComputer);
  // The person's own servers before the connected-apps aggregation: an engine lists tools in mount order, so a dedicated
  // server's tools come ahead of composio's pack, and a tool budget's remainder reaches them first. A residual name
  // collision still keeps the built-in, the aggregation included.
  for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
    if (servers.some((existing) => existing.name === name)
      || (name === "composio" && turn.integrations?.composio)
      || (name === OWN_APPS_SERVER && turn.integrations?.composioOwn)) continue;
    const apps = appMountFor(name, turn);
    if (apps && !("url" in server)) observedCommands.set(name, apps);
    const stdio = "url" in server ? mcpStdioServer(server, { nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(apps ? { apps } : {}) })
      : (apps || schemaProfile) && turn.toolScope === undefined
        ? gateServer({ name, server, threadId: turn.threadId, budget: 0, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(apps ? { apps } : {}), schemaProfile })
      : server;
    if (!stdio) continue;
    servers.push({ name, command: stdio.command, args: stdio.args ?? [], env: stdio.env ?? {} });
  }
  // Composio and own apps after the person's servers: the fallback when no dedicated server covers a call.
  add("composio", turn.integrations?.composio);
  add(OWN_APPS_SERVER, turn.integrations?.composioOwn);
  const profiled = (server: TurnStdioMcpServer) =>
    schemaProfile ? { ...server, env: { ...server.env, [TOOL_SCHEMA_PROFILE_ENV]: schemaProfile } } : server;
  const fitted = turn.toolScope === undefined ? servers.map(profiled) : servers.filter((server) => canUseMcpServer(turn.toolScope, server.name)).map((server) => {
    const apps = observedCommands.get(server.name);
    const gated = gateServer({ name: server.name, server: { command: server.command, args: server.args, env: server.env },
      threadId: turn.threadId, budget: 0, toolScope: turn.toolScope, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(apps ? { apps } : {}), schemaProfile });
    if (!gated) throw new Error("Tool selection requires an MCP gate.");
    return profiled({ name: server.name, command: gated.command, args: gated.args, env: gated.env });
  });
  return toolBudget === undefined ? fitted : withToolShares(fitted, turn, toolBudget);
}

/** OpenMausBot's proxies and gates that cap their list at OMB_TOOL_LIMIT. */
const LIMITING_PROXY = /(?:^|[\\/])(?:agents-proxy|harness-mcp-proxy|connector-proxy|mcp-gate|mcp-remote-proxy)\.[jt]s$/;

/** Each server's share of `budget` tools in its environment, the agents server's whole list first; a server that would
 * not read its share goes behind a gate that does. */
function withToolShares(servers: TurnStdioMcpServer[], turn: SendTurnInput, budget: number): TurnStdioMcpServer[] {
  const agents = turn.integrations?.agents;
  const shares = shareToolBudget(servers.map((server) => server.name === "agents" && agents
    ? { name: server.name, tools: agentsToolList(agents.env).listed.length } : { name: server.name }), budget);
  return servers.map((server) => {
    const share = { [TOOL_LIMIT_ENV]: String(shares.get(server.name) ?? 0) };
    if (server.args.some((arg) => LIMITING_PROXY.test(arg))) return { ...server, env: { ...server.env, ...share } };
    const gated = gateServer({ name: server.name, server: { command: server.command, args: server.args, env: server.env },
      threadId: turn.threadId, budget: 0, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, limitsTools: true });
    if (!gated) throw new Error("A tool limit requires an MCP gate.");
    return { name: server.name, command: gated.command, args: gated.args, env: { ...gated.env, ...share } };
  });
}

type NameValue = Array<{ name: string; value: string }>;
export type AcpMcpServer = { name: string; command: string; args: string[]; env: NameValue }
  | { type: "http"; name: string; url: string; headers: NameValue };

/** The bearer the turn's "agents" server carries (stdio env or HTTP header); null when the turn mounts none. Behind a
 * tool-selection gate (mcp-gate-config.ts) it rides in the gate's upstream, kept as JSON in the gate's own env. */
export function agentsBearerOf(servers: AcpMcpServer[]): string | null {
  const agents = servers.find((server) => server.name === "agents");
  if (!agents) return null;
  if (!("command" in agents)) return agents.headers.find(({ name }) => name.toLowerCase() === "authorization")?.value ?? null;
  return stdioBearer(Object.fromEntries(agents.env.map(({ name, value }) => [name, value])), 2);
}

function stdioBearer(env: Record<string, unknown>, depth: number): string | null {
  if (typeof env.OMB_COMMS_TOKEN === "string") return env.OMB_COMMS_TOKEN;
  if (depth === 0) return null;
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || !(name === "OMB_GATE_UPSTREAM" || name.startsWith("OMB_GATE_CONFIG_"))) continue;
    try {
      const parsed = JSON.parse(value) as Record<string, unknown>;
      const inner = name === "OMB_GATE_UPSTREAM" ? parsed.env : parsed;
      const found = inner && typeof inner === "object" ? stdioBearer(inner as Record<string, unknown>, depth - 1) : null;
      if (found !== null) return found;
    } catch { /* not a gate's JSON */ }
  }
  return null;
}

const HARNESS_KINDS = ["browser", "computer", "data", "email", "device"] as const;

/** OpenMausBot's own server behind a stdio proxy, as its HTTP endpoint on this server; null for any other server (the
 * person's, or one wrapped in a tool-selection gate). */
export function ownMcpOverHttp(server: TurnStdioMcpServer): { url: string; headers: Record<string, string> } | null {
  const harness = server.env.OMB_HARNESS_URL;
  if (!harness || !/^http:\/\/127\.0\.0\.1:\d+$/.test(harness)) return null;
  const script = server.args.findIndex((arg) => /(?:^|[\\/])(?:harness-mcp-proxy|agents-proxy)\.[jt]s$/.test(arg));
  if (script < 0) return null;
  if (/agents-proxy\.[jt]s$/.test(server.args[script]!)) {
    const token = server.env.OMB_COMMS_TOKEN;
    if (!token) return null;
    const settings = Object.fromEntries(AGENTS_MCP_ENV.flatMap((key) => server.env[key] === undefined ? [] : [[key, server.env[key]]]));
    return { url: `${harness}${OWN_MCP_HTTP_PATH}agents`, headers: { authorization: `Bearer ${token}`,
      [AGENTS_ENV_HEADER]: Buffer.from(JSON.stringify(settings)).toString("base64url") } };
  }
  const kind = HARNESS_KINDS.find((candidate) => candidate === server.args[script + 1]);
  const token = kind && server.env[harnessMcpTokenEnv(kind)];
  const limit = server.env[TOOL_LIMIT_ENV];
  const share = toolListShare(server.env[TOOL_SCHEMA_PROFILE_ENV]) === undefined ? undefined : server.env[TOOL_SCHEMA_PROFILE_ENV];
  return kind && token ? { url: `${harness}${OWN_MCP_HTTP_PATH}${kind}`,
    headers: { authorization: `Bearer ${token}`, ...(limit === undefined ? {} : { [TOOL_LIMIT_HEADER]: limit }), ...(share === undefined ? {} : { [TOOL_SHARE_HEADER]: share }) } } : null;
}

/** The turn's MCP servers as ACP session/new takes them. stdio is the baseline every ACP agent supports; an agent that
 * reaches servers by URL (`http`) gets OpenMausBot's own as endpoints of this server instead of a proxy process each.
 * `engine` is the driver kind, whose provider may limit each tool's schema; `toolBudget`, how many MCP tools the model's
 * provider takes in all; `textOnlyTools`, that the model reads text only, so every server's tool results replace images
 * with a note — and the URL form is not used, whose endpoints strip nothing. */
export function acpMcpServers(turn: SendTurnInput, options: { http?: boolean; engine?: string; toolBudget?: number; textOnlyTools?: boolean; env?: Record<string, string | undefined> } = {}): AcpMcpServer[] {
  if ((turn as CaptureTurn)[CAPTURE_TURN]) {
    const raw = turnStdioMcpServers(turn).map(server => ({ ...server, env: pairs(server.env) }));
    const constructors = Object.fromEntries(raw.map(server => {
      const original = server.name === "agents" ? turn.integrations?.agents : undefined;
      const list = server.name === "browser" ? null : original ? ownServerToolList({ name: server.name, ...original, env: pairs(original.env ?? {}) }) : ownServerToolList(server);
      return [server.name, list?.filter(tool => allowsTool(turn.toolScope, { kind: "mcp", server: server.name, name: tool.name })) ?? null];
    }));
    return captureMounts(turn, raw, constructors);
  }
  if (boundaryEnabled(options.engine, options.env ?? process.env)) {
    const servers = turnStdioMcpServers(turn).map((server) => ({ ...server, env: pairs(server.env) }));
    return planBoundary(turn, servers, options.env ?? process.env);
  }
  const schemaProfile = toolSchemaProfileFor({ engine: options.engine })?.id;
  const discovery = externalToolDiscoveryEnabled(options.engine, options.env ?? process.env) ? externalDiscoveryServers(turn) : new Set<string>();
  const servers = turnStdioMcpServers(turn, { schemaProfile, toolBudget: options.toolBudget })
    .map((server) => discovery.has(server.name) ? { ...server, env: { ...server.env, [TOOL_DIRECTORY_ENV]: "1" } } : server)
    .map((server) => options.textOnlyTools === true
      ? { ...server, env: { ...server.env, [TEXT_ONLY_TOOLS_ENV]: "1" } }
      : server)
    .map((server) => ({ ...server, env: pairs(server.env) }));
  return options.http && options.textOnlyTools !== true ? acpOwnServersOverHttp(servers) : servers;
}

/** `servers` with each of OpenMausBot's own stdio proxies as its endpoint on this server; every other server as it was. */
export function acpOwnServersOverHttp(servers: AcpMcpServer[]): AcpMcpServer[] {
  return servers.map((server) => {
    if (!("command" in server)) return server;
    const own = ownMcpOverHttp({ ...server, env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) });
    return own ? { type: "http", name: server.name, url: own.url, headers: pairs(own.headers) } : server;
  });
}

const pairs = (record: Record<string, string>): NameValue => Object.entries(record).map(([name, value]) => ({ name, value: String(value) }));
