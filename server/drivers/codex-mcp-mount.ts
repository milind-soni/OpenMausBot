import type { StdioMcpSpec } from "../contracts.ts";
import { BOX_NO_PROXY_ENV, BOX_PROXY_ENV, botBox } from "../bot-box/box.ts";
import { boxEnvironmentAllows } from "../bot-box/env.ts";
import { withOwnEnvNames } from "../mcp-server-env.ts";
import { tomlInlineTable } from "./codex-process.ts";
import { ownMcpHttpEnabled, withLoopbackNoProxy } from "./own-mcp-http.ts";
import { ownMcpOverHttp } from "./turn-mcp.ts";

/** Codex's default for one MCP server's tools (openai/codex#17843): "auto"
 * runs without asking only tools the server marks read-only, "approve" runs
 * every tool without asking, "prompt" asks for each call. */
export type McpApprovalMode = "approve" | "auto" | "prompt";

/** Where a mount's settings go: `-c` arguments on the app-server's command line, or the dotted keys of a thread's
 * `config`, which merge with the command line's per key (checked on codex-cli 0.172.0). Windows caps a command line at
 * 32,767 characters, about 40 proxied URL servers, so a bot's own servers go in the thread's config. */
export type McpConfigTarget = string[] | Record<string, unknown>;

function configSetter(target: McpConfigTarget): (key: string, value: string | readonly string[] | Record<string, string>) => void {
  if (!Array.isArray(target)) return (key, value) => { target[key] = value; };
  return (key, value) => target.push("-c", `${key}=${typeof value === "object" && !Array.isArray(value) ? tomlInlineTable(value as Record<string, string>) : JSON.stringify(value)}`);
}

/** Codex starts every MCP server from its one environment and has no setting that renames a variable (codex-cli 0.180.0). */
export function mountMcpServer(
  target: McpConfigTarget,
  env: Record<string, string | undefined>,
  name: string,
  mounted: StdioMcpSpec,
  approval: McpApprovalMode = "auto",
  /** Written into the mount's own `env` table: its process gets them, Codex's command shell does not. */
  literalEnv: Record<string, string> = {},
  written: Set<string> = new Set(),
  /** More names Codex hands the server from its own environment; a name it does not have is skipped. */
  forward: readonly string[] = [],
  /** A person's own command server: its variables may have any name, so none reaches Codex's environment under it. */
  personal = false,
): void {
  const prefix = `mcp_servers.${name}`;
  const set = configSetter(target);
  if (mountOwnOverHttp(set, env, prefix, mounted, approval, written)) return;
  const alone = (personal && Object.keys(mounted.env).length > 0) || Object.entries(mounted.env).some(([key, value]) => env[key] !== undefined && env[key] !== value);
  const server = alone ? withOwnEnvNames(name, personal ? withinBox(mounted, forward) : mounted) : mounted;
  Object.assign(env, server.env);
  for (const name of Object.keys(server.env)) written.add(name);
  set(`${prefix}.command`, server.command);
  set(`${prefix}.args`, server.args);
  // Names only, so credentials never appear in process listings or the thread's config.
  set(`${prefix}.env_vars`, [...new Set([...Object.keys(server.env), ...forward])]);
  const literal = alone ? { ...literalEnv, ELECTRON_RUN_AS_NODE: "1" } : literalEnv;
  if (Object.keys(literal).length) set(`${prefix}.env`, literal);
  if (approval !== "prompt") set(`${prefix}.default_tools_approval_mode`, approval);
}

/** In the bot box the network is reached only through the box's proxy (bot-box/box.ts), and Codex starts an MCP server with
 * just a few env names plus env_vars: a person's own stdio server would otherwise look hosts up itself and fail. */
export function boxProxyEnvNames(boxed: boolean = botBox.enabled()): string[] {
  return boxed ? [...BOX_PROXY_ENV, ...BOX_NO_PROXY_ENV] : [];
}

/** Codex's own bubblewrap needs mount(), which the bot box's seccomp filter refuses: there the box is the sandbox. */
export function codexInSeccompBox(): boolean {
  return botBox.enabled() && botBox.seccomp() !== null;
}

/** Security: in the bot box a person's server never sets the names no box may have, nor the proxy it is handed (`forward`). */
function withinBox(server: StdioMcpSpec, forward: readonly string[], boxed: boolean = botBox.enabled()): StdioMcpSpec {
  if (!boxed) return server;
  return { ...server, env: Object.fromEntries(Object.entries(server.env).filter(([name]) => !forward.includes(name) && boxEnvironmentAllows(name, new Set(), new Set([name])))) };
}

/** One of OpenMausBot's own stdio proxies as Codex's streamable HTTP server, where that setting is on (own-mcp-http.ts):
 * no proxy process. The token stays in Codex's environment under the name the proxy read it from, and argv names it only
 * (`bearer_token_env_var`); the other headers (the agents server's settings, a tool limit) go as `http_headers`. Checked
 * on codex-cli 0.50.0, 0.80.0, 0.117.0, 0.146.0 and 0.169.0. */
function mountOwnOverHttp(set: ReturnType<typeof configSetter>, env: Record<string, string | undefined>, prefix: string, server: StdioMcpSpec,
  approval: McpApprovalMode, written: Set<string>): boolean {
  const http = ownMcpHttpEnabled() ? ownMcpOverHttp({ name: prefix, command: server.command, args: server.args, env: server.env }) : null;
  const tokenName = http && Object.keys(server.env).find((key) => http.headers.authorization === `Bearer ${server.env[key]}`);
  if (!http || !tokenName) return false;
  env[tokenName] = server.env[tokenName];
  withLoopbackNoProxy(env);
  written.add(tokenName);
  const { authorization: _token, ...headers } = http.headers;
  set(`${prefix}.url`, http.url);
  set(`${prefix}.bearer_token_env_var`, tokenName);
  if (Object.keys(headers).length) set(`${prefix}.http_headers`, headers);
  if (approval !== "prompt") set(`${prefix}.default_tools_approval_mode`, approval);
  return true;
}
