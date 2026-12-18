import type { McpServerSpec } from "./contracts.ts";

const MCP_OAUTH_SERVERS = Symbol("openmausbot.mcpOAuthServers");

export function markOAuthServers<T extends Record<string, McpServerSpec>>(servers: T, names: ReadonlySet<string>): T {
  Object.defineProperty(servers, MCP_OAUTH_SERVERS, { value: names, configurable: true });
  return servers;
}

export function oauthServersOf(servers: Record<string, McpServerSpec> | undefined): ReadonlySet<string> | undefined {
  if (!servers) return undefined;
  const names = (servers as unknown as Record<PropertyKey, unknown>)[MCP_OAUTH_SERVERS];
  return names instanceof Set ? names as ReadonlySet<string> : undefined;
}
