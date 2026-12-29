// One session's MCP tool budget shared out among every server in it, not only OpenMausBot's own: connected apps and the
// person's own servers reach the engine through OpenMausBot's relays, and each relay fits what it lists into the share
// it is given here. Their lists are known only once they answer, so each relay records the list it relayed and the next
// session sizes its share by that record. Until there is one, a relayed server is set aside what the known lists leave
// at their shortest: description text is lost, not tools.
// Measured on the native Antigravity CLI 1.5.18 (google-antigravity/antigravity-cli#1530): past the budget it leaves out
// the session's largest tools first, whichever server they come from, so to a person the cut looks like a size limit for
// one tool; and it refuses any tool whose `mcp_<server>_<tool>` is not 1 to 64 of [a-zA-Z0-9_-], whatever its size.
// A session that would have to leave tools out even at its shortest first serves the person's own servers through a tool
// search, largest first, as Codex does: each then lists only its search, describe and call tools, and every tool stays reachable.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { DATA_DIR } from "../config.ts";
import { ToolDirectory, type CatalogTool } from "../mcp-directory.ts";
import { TOOL_KEEP_HEADROOM, toolListFloorBytes, type ListedTool } from "../tool-list-budget.ts";
import { readRecordedToolList, TOOL_LIST_RECORD_ENV, TOOL_LIST_SHARE_ENV } from "../tool-list-share.ts";
import { ownServerToolList, sessionToolShares, withOwnShare, withSessionToolShares } from "./own-mcp-session-budget.ts";
import type { AcpMcpServer } from "./turn-mcp.ts";

/** "0" counts only OpenMausBot's own servers in the budget, and leaves every other server's list as it is. */
export const SESSION_TOOL_BUDGET_ENV = "OMB_SESSION_TOOL_BUDGET";

/** The least set aside for a server whose list is not known yet. */
export const UNKNOWN_LIST_RESERVE = 8_000;

/** The least set aside for the tool names of the servers an engine lists lazily, which it still shows the model. */
export const LAZY_NAMES_RESERVE = 4_000;

/** Servers every session lists in full: OpenMausBot's own and the connected apps. The rest may be served through a search. */
export const CORE_SERVERS: ReadonlySet<string> = new Set(["agents", "computer", "browser", "composio", OWN_APPS_SERVER]);

const RELAY = /(?:^|[\\/])(?:connector-proxy|mcp-gate|mcp-remote-proxy|local-computer-proxy|container-mcp|vps-container-mcp)\.[jt]s$/;
/** The tool names the native CLI accepts, as `mcp_<server>_<tool>`. */
const CLI_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** The relays that can serve their tools through a search, and the names a search takes. */
const GATE = /(?:^|[\\/])mcp-gate\.[jt]s$/;
const REMOTE = /(?:^|[\\/])mcp-remote-proxy\.[jt]s$/;
const SEARCH_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const REMOTE_DIRECTORY_ENV = "OMB_REMOTE_MCP_DIRECTORY";

type Env = Array<{ name: string; value: string }>;
type Stdio = Extract<AcpMcpServer, { command: string }>;
const valueOf = (env: Env, name: string) => env.find((entry) => entry.name === name)?.value;

export interface SessionBudgetOptions {
  /** The turn owns the estimates even when no descriptor advertises a bot ID. */
  botId?: string;
  selection?: string;
  env?: NodeJS.ProcessEnv;
  /** Where relays record the lists they relay. */
  recordsDir?: string;
  log?: (line: string) => void;
  /** Whether the engine loads a server's tool definitions only when the model asks for them. Those cost the session's
   * budget their names alone, so they are listed in full. */
  lazy?: (server: string) => boolean;
}

export function toolListRecordPath(recordsDir: string, botId: string, server: string): string {
  return join(recordsDir, `${createHash("sha256").update(`${botId}\0${server}`).digest("hex").slice(0, 40)}.json`);
}

/** Where the relay of `server`, one of `servers`, records its list. Size the catalog this session can actually see: never
 * reuse a capped or restricted estimate after lifting the restriction, or an old unscoped estimate left by an earlier planner. */
function recordOf(server: Stdio, servers: readonly AcpMcpServer[], options: SessionBudgetOptions): string {
  const botId = options.botId ?? servers.map((entry) => ("command" in entry ? valueOf(entry.env, "OMB_BOT_ID") : undefined)).find(Boolean) ?? "";
  const key = JSON.stringify([server.name, options.selection, valueOf(server.env, "OMB_TOOL_LIMIT"), valueOf(server.env, "OMB_TOOL_SCHEMA_PROFILE")]);
  return toolListRecordPath(options.recordsDir ?? join(DATA_DIR, "tool-list-records"), botId, key);
}

/** The tools of `tools` the native CLI refuses for their name under server `server`. */
export function cliRefusedToolNames(server: string, tools: readonly ListedTool[]): string[] {
  return tools.filter((tool) => !CLI_TOOL_NAME.test(`mcp_${server}_${tool.name}`)).map((tool) => tool.name);
}

/** One of OpenMausBot's own servers behind a tool-selection gate: its list, which the gate narrows. */
function gatedOwnList(server: AcpMcpServer & { env: Env }): readonly ListedTool[] | null {
  try {
    const upstream = JSON.parse(valueOf(server.env, "OMB_GATE_UPSTREAM") ?? "") as { command?: unknown; args?: unknown; env?: unknown };
    if (typeof upstream.command !== "string" || !Array.isArray(upstream.args)) return null;
    const env = upstream.env && typeof upstream.env === "object" ? Object.entries(upstream.env as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value) })) : [];
    return ownServerToolList({ name: server.name, command: upstream.command, args: upstream.args.map(String), env });
  } catch {
    return null;
  }
}

type Planned =
  | { server: AcpMcpServer; kind: "own"; tools: readonly ListedTool[] }
  | { server: Stdio; kind: "relay"; tools: readonly ListedTool[] | number; record: string; gatedOwn: boolean; searched?: boolean }
  | { server: AcpMcpServer; kind: "other" };

/** `servers` with every server the session can size given its share of `budget`: OpenMausBot's own by their
 * OMB_TOOL_SCHEMA_PROFILE, relayed ones by OMB_TOOL_LIST_SHARE (and OMB_TOOL_LIST_RECORD, where they record their list). */
export function withSessionToolBudget(servers: AcpMcpServer[], budget: number, options: SessionBudgetOptions = {}): AcpMcpServer[] {
  const { lazy, ...rest } = options;
  if (lazy && servers.some((server) => lazy(server.name))) return withLazyServers(servers, budget, lazy, rest);
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.warn(line));
  if (env[SESSION_TOOL_BUDGET_ENV] === "0") return withSessionToolShares(servers, budget, log);
  const planned: Planned[] = servers.map((server) => {
    const own = ownServerToolList(server);
    if (own) return { server, kind: "own", tools: own };
    if (!("command" in server) || !server.args.some((arg) => RELAY.test(arg))) return { server, kind: "other" };
    const record = recordOf(server, servers, options);
    const gated = gatedOwnList(server);
    return { server, kind: "relay", tools: readRecordedToolList(record) ?? gated ?? UNKNOWN_LIST_RESERVE, record, gatedOwn: gated !== null };
  });
  const unknown = planned.filter((entry) => entry.kind === "relay" && typeof entry.tools === "number");
  if (unknown.length) {
    const known = planned.reduce((sum, entry) => sum + (entry.kind === "other" ? UNKNOWN_LIST_RESERVE : typeof entry.tools === "number" ? 0 : toolListFloorBytes(entry.tools)), 0);
    const reserve = Math.max(UNKNOWN_LIST_RESERVE, Math.floor((budget + TOOL_KEEP_HEADROOM - known) / unknown.length));
    for (const entry of unknown) if (entry.kind === "relay") entry.tools = reserve;
  }
  if (!planned.some((entry) => entry.kind !== "other")) return servers;
  const others = planned.filter((entry) => entry.kind === "other");
  const sized = planned.filter((entry) => entry.kind !== "other");
  const lists = [...sized.map((entry) => entry.tools), ...others.map(() => UNKNOWN_LIST_RESERVE)];
  // Connected apps keep their own search and run tools, so their actions stay reachable when some of their tools go. One of
  // OpenMausBot's own servers behind a tool-selection gate is relayed, but keeps its place as its own. A relay already
  // served through a search lists only its three search tools, which it keeps.
  const yields = () => [...sized.map((entry) => entry.kind === "relay" && !entry.gatedOwn && !entry.searched), ...others.map(() => false)];
  const over = (at: { bytes: number; fits: boolean }) => !at.fits && at.bytes > budget + TOOL_KEEP_HEADROOM;
  let { shares, bytes, fits } = sessionToolShares(lists, budget, yields());
  // Past the point where tools would be left out, the person's own servers are served through a tool search first, largest
  // first, so their tools stay reachable; only what still does not fit leaves tools out.
  if (over({ bytes, fits })) {
    const searchable = sized.filter((entry): entry is Extract<Planned, { kind: "relay" }> => entry.kind === "relay" && !entry.gatedOwn && canSearch(entry.server))
      .sort((a, b) => listBytes(b.tools) - listBytes(a.tools));
    const moved: string[] = [];
    for (const entry of searchable) {
      entry.searched = true;
      moved.push(entry.server.name);
      ({ shares, bytes, fits } = sessionToolShares([...sized.map(listOf), ...others.map(() => UNKNOWN_LIST_RESERVE)], budget, yields()));
      if (!over({ bytes, fits })) break;
    }
    if (moved.length) log(`[mcp] this session's MCP tools are over the ${budget}-byte tool budget, so ${moved.join(", ")} ${moved.length === 1 ? "is" : "are"} served through a tool search`);
  }
  if (over({ bytes, fits })) {
    log(`[mcp] this session's MCP tools (${sized.map((entry) => entry.server.name).join(", ")}) come to ${bytes} bytes at their shortest, ${bytes - budget} over the ${budget}-byte tool budget; each server leaves out its largest tools, never a protected one, the relayed servers first, so the engine leaves out none`);
  }
  if (others.length) log(`[mcp] ${others.map((entry) => entry.server.name).join(", ")}: not relayed by OpenMausBot, so not fitted to the session's tool budget (${UNKNOWN_LIST_RESERVE} bytes set aside each)`);
  for (const entry of sized) {
    const refused = typeof entry.tools === "number" ? [] : cliRefusedToolNames(entry.server.name, entry.tools);
    if (refused.length) log(`[mcp] ${entry.server.name}: the engine refuses ${refused.length} tool(s) whose name as mcp_${entry.server.name}_<tool> is over 64 characters or not [a-zA-Z0-9_-]: ${refused.join(", ")}`);
  }
  const shareOf = new Map(sized.map((entry, index) => [entry.server, shares[index]!]));
  return planned.map((entry) => {
    const share = shareOf.get(entry.server);
    if (share === undefined || entry.kind === "other") return entry.server;
    if (entry.kind === "own") return withOwnShare(entry.server, share);
    if (entry.searched) return searchedRelay(entry.server, share, entry.record);
    const kept = entry.server.env.filter(({ name }) => name !== TOOL_LIST_SHARE_ENV && name !== TOOL_LIST_RECORD_ENV);
    return { ...entry.server, env: [...kept, { name: TOOL_LIST_SHARE_ENV, value: String(share) }, { name: TOOL_LIST_RECORD_ENV, value: entry.record }] };
  });
}

/** `servers` on an engine that lazy-loads some of them. Those list every tool, since the session holds only their names; a
 * relay among them records its list, by which the next session counts them. The others share what the names leave, never
 * so little that one of them leaves a tool out: that the native CLI counts these names in its budget is assumed, not
 * measured. */
function withLazyServers(servers: AcpMcpServer[], budget: number, lazy: (server: string) => boolean, options: SessionBudgetOptions): AcpMcpServer[] {
  const relays = (options.env ?? process.env)[SESSION_TOOL_BUDGET_ENV] !== "0";
  let names = 0;
  let floor = 0;
  const listed = servers.map((server) => {
    const relay = relays && "command" in server && server.args.some((arg) => RELAY.test(arg)) ? server : null;
    const record = relay ? recordOf(relay, servers, options) : "";
    const tools = ownServerToolList(server) ?? (relay && (readRecordedToolList(record) ?? gatedOwnList(relay)));
    if (!lazy(server.name)) {
      floor += tools ? toolListFloorBytes(tools) : budget;
      return server;
    }
    for (const tool of tools ?? []) names += Buffer.byteLength(`mcp_${server.name}_${tool.name}`) + 1;
    if (!relay) return server;
    const kept = relay.env.filter(({ name }) => name !== TOOL_LIST_SHARE_ENV && name !== TOOL_LIST_RECORD_ENV);
    return { ...relay, env: [...kept, { name: TOOL_LIST_RECORD_ENV, value: record }] };
  });
  const eager = servers.filter((server) => !lazy(server.name));
  const fitted = withSessionToolBudget(eager, budget - Math.max(LAZY_NAMES_RESERVE, Math.min(names, budget - floor)), options);
  const fittedOf = new Map(eager.map((server, index) => [server, fitted[index]!]));
  return listed.map((server) => fittedOf.get(server) ?? server);
}

const listBytes = (tools: readonly ListedTool[] | number) => (typeof tools === "number" ? tools : toolListFloorBytes(tools));

/** What a server's tool search lists in its place: the directory's three tools, which name the tools behind them. */
function searchList(server: string, tools: readonly ListedTool[] | number): readonly ListedTool[] {
  return new ToolDirectory(typeof tools === "number" ? [] : tools as readonly CatalogTool[]).listed({ server }) as unknown as ListedTool[];
}

function listOf(entry: Exclude<Planned, { kind: "other" }>): readonly ListedTool[] | number {
  return entry.kind === "relay" && entry.searched ? searchList(entry.server.name, entry.tools) : entry.tools;
}

/** A relay of the person's own server (not one of OpenMausBot's behind a tool-selection gate) that can serve its
 * tools through a search under its name. */
function canSearch(server: Stdio): boolean {
  if (CORE_SERVERS.has(server.name) || !SEARCH_NAME.test(server.name) || server.args.includes("--config-env") || gatedOwnList(server)) return false;
  return server.args.some((arg) => GATE.test(arg)) ? valueOf(server.env, "OMB_GATE_UPSTREAM") !== undefined
    : server.args.some((arg) => REMOTE.test(arg));
}

/** A relay serving its tools through a search: it records its whole list where the next session sizes it (not the three
 * tools it lists), and fits those three into `share`. */
function searchedRelay(server: Stdio, share: number, record: string): AcpMcpServer {
  const settings = [TOOL_LIST_SHARE_ENV, TOOL_LIST_RECORD_ENV, "OMB_GATE_SEARCH", "OMB_GATE_RECORD", REMOTE_DIRECTORY_ENV];
  const kept = server.env.filter(({ name }) => !settings.includes(name));
  const search = server.args.some((arg) => GATE.test(arg))
    ? [{ name: "OMB_GATE_SEARCH", value: "always" }, { name: "OMB_GATE_RECORD", value: record }]
    : [{ name: REMOTE_DIRECTORY_ENV, value: JSON.stringify({ ...earlierToolScope(valueOf(server.env, REMOTE_DIRECTORY_ENV)), name: server.name, always: true, record }) }];
  return { ...server, env: [...kept, ...search, { name: TOOL_LIST_SHARE_ENV, value: String(share) }] };
}

/** The tool selection of an earlier search setting, which the search keeps. */
function earlierToolScope(raw: string | undefined): { toolScope?: unknown } {
  try {
    const value = JSON.parse(raw ?? "") as { toolScope?: unknown } | null;
    return value && typeof value === "object" && value.toolScope !== undefined ? { toolScope: value.toolScope } : {};
  } catch {
    return {};
  }
}
