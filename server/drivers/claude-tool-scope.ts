import { canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { nativeDenyNames, nativeDenyRule } from "../../shared/tool-scope-support.ts";
import type { SendTurnInput } from "../contracts.ts";
import { appMountFor, customServerGate, gateServer, type StdioServer } from "../mcp-gate-config.ts";
import { directStart } from "../mcp-inline-start.ts";
import { withListCaches } from "../mcp-list-cache.ts";
import { unbridgedServer } from "./agents-bridge.ts";
import { claudeOwnHttpMount, claudeOwnMcpOverHttp, ownMcpHttpEnabled } from "./own-mcp-http.ts";

/** The built-in tools a bot's selection excludes, as Claude Code's own names. */
export function claudeNativeDenies(scope: ToolScope | undefined): string[] {
  const rule = nativeDenyRule(scope);
  if (rule !== undefined) throw new Error(`claudeAgent: native:${rule} is not a tool name. Exclude a built-in tool by its name alone.`);
  return nativeDenyNames(scope);
}

// HTTP can replace a selection gate only when every tool on this server is allowed, including future tools.
function wholeServer(scope: ToolScope, name: string): boolean {
  return (scope.allow === undefined || scope.allow.includes(`mcp:${name}:*`))
    && !scope.deny?.some((selector) => selector.startsWith(`mcp:${name}:`));
}

/** Claude Code expands `${NAME}` in the arguments it is given, so a server that has one keeps its own. */
function startedFromFile(server: unknown): unknown {
  const { command, args } = (server ?? {}) as Partial<StdioServer>;
  const plain = typeof command === "string" && Array.isArray(args) && args.every((arg) => typeof arg === "string" && !arg.includes("${"));
  return plain ? directStart(server as StdioServer & { args: string[] }) : server;
}

/** Applies the turn's selection and budgets to Claude's mounts. Returns true if a built-in uses loopback HTTP. */
export function configureClaudeMcp(servers: Record<string, unknown>, turn: SendTurnInput, owned: ReadonlySet<string>,
  env: NodeJS.ProcessEnv, nodeEnv: Record<string, string>): boolean {
  const { threadId, toolScope } = turn;
  const enabled = ownMcpHttpEnabled();
  let converted = false;
  for (const name of toolScope === undefined ? owned : Object.keys(servers)) {
    if (!canUseMcpServer(toolScope, name)) { delete servers[name]; continue; }
    const server = servers[name], apps = appMountFor(name, turn);
    if (enabled && toolScope && !owned.has(name) && !apps && wholeServer(toolScope, name)) {
      const http = claudeOwnHttpMount(name === "agents" ? unbridgedServer(server as StdioServer) : server);
      if (typeof http?.url === "string" && http.url.endsWith(`/${name}`)) {
        servers[name] = http;
        converted = true;
        continue;
      }
    }
    const gated = gateServer({ name, server, threadId, nodeEnv, toolScope, apps,
      ...customServerGate(name, owned.has(name), turn.integrations?.customResultBudgets, env) });
    if (gated) servers[name] = { ...gated, ...((server as { alwaysLoad?: unknown })?.alwaysLoad === true ? { alwaysLoad: true } : {}) };
    else if (owned.has(name)) servers[name] = startedFromFile(server);
  }
  withListCaches(servers, turn, owned);
  return toolScope === undefined ? claudeOwnMcpOverHttp(servers, enabled) : converted;
}
