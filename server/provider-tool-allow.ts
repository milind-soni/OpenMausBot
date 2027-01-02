// The grant key binds approval to the instance, the exact MCP server/tool and that server's config, so editing the server invalidates it.
import { createHash } from "node:crypto";

import { effectiveToolName, isOutboundMcpTool } from "../shared/outbound.ts";

/** The app's own bridges: their launch carries a token for one turn, so a grant names the bridge instead. */
const BUILTIN_SERVERS: ReadonlySet<string> = new Set(["composio", "own_apps", "agents", "browser", "data", "device", "email", "icloudcalendar", "dweb"]);
/** Tools that drive a computer or a phone: each use is asked, never remembered. */
const CONTROLS_A_DEVICE: ReadonlySet<string> = new Set(["computer", "phone", "openmausbot_phone"]);
export const CONTROL_TOOLS: ReadonlySet<string> = new Set(["agents:shared_computer"]);

/** Engines that ask about servers from their own config, which the app cannot read (Hermes: its config.yaml). */
const OWN_MCP_CONFIG: ReadonlySet<string> = new Set(["hermesAgent"]);

/** What a grant on `server` is tied to: the server as configured, a built-in bridge by its name, a server from the
 * engine's own config by the engine and its name, or nothing for a server none of these. */
export function providerToolConfig(server: string, configured: Record<string, unknown>, provider?: string): unknown {
  if (Object.hasOwn(configured, server)) return configured[server];
  if (BUILTIN_SERVERS.has(server)) return { builtin: server };
  return provider && OWN_MCP_CONFIG.has(provider) ? { engineOwn: provider, server } : undefined;
}

export interface ProviderMcpTool {
  server: string;
  tool: string;
}

/** Provider-facing MCP tool names are mcp__<server>__<tool>. */
export function providerMcpTool(name: string): ProviderMcpTool | null {
  if (!name.startsWith("mcp__")) return null;
  const parts = name.split("__");
  if (parts.length < 3 || parts[0] !== "mcp" || !parts[1] || !parts.slice(2).join("__")) return null;
  return { server: parts[1], tool: parts.slice(2).join("__") };
}

/** Whether `name` sends something through a server that will not hold it back, as the app's own bridges do for themselves. */
export function sendsUnguarded(name: string): boolean {
  const call = providerMcpTool(name);
  return call !== null && !BUILTIN_SERVERS.has(call.server) && isOutboundMcpTool(call.server, call.tool);
}

/** The MCP tool a request names, including a generic ACP ask that names it only in its summary ("Run mcp_<server>_<tool>")
 * or reports the flattened name directly. A flattened name is resolved only when exactly one of `servers` and the
 * built-in bridges fits it: `servers` must name everything the turn could mount — member-personal and lent servers
 * included, which the grant list omits — or a report could be attributed to the shorter prefix it only shares.
 * `named` is the pair a driver reported itself; it counts only for a server in `servers`. */
export function providerRequestTool(
  name: string,
  summary: string | undefined,
  servers: Record<string, unknown>,
  named?: ProviderMcpTool,
): ProviderMcpTool | null {
  if (named) return Object.hasOwn(servers, named.server) ? named : null;
  const parsed = providerMcpTool(name);
  if (parsed) return parsed;
  const flattened = effectiveToolName(name, summary);
  if (!flattened.startsWith("mcp_")) return null;
  const rest = flattened.slice("mcp_".length);
  const matches = [...new Set([...Object.keys(servers), ...BUILTIN_SERVERS])].filter((candidate) =>
    candidate.length > 0 && rest.length > candidate.length + 1 && rest.startsWith(`${candidate}_`));
  if (matches.length !== 1) return null;
  const server = matches[0]!;
  return { server, tool: rest.slice(server.length + 1) };
}

/** The durable key a resolved tool's `<server>/<tool>` identity gets; null for a send, a computer or phone tool,
 * or no server config. Outbound status is decided on the resolved pair, never the flat report: its own tokens start
 * with the server's second `_`-part, which can pass for a read verb and hide a send — and rebuilding an
 * `mcp__<server>__<tool>` string would re-split a `__` inside the server name into the action. */
export function providerResolvedToolAllowKey(
  providerInstanceId: string,
  parsed: ProviderMcpTool | null,
  serverConfig: unknown,
): string | null {
  if (!parsed || !providerInstanceId || serverConfig === undefined || isOutboundMcpTool(parsed.server, parsed.tool)) return null;
  if (CONTROLS_A_DEVICE.has(parsed.server) || CONTROL_TOOLS.has(`${parsed.server}:${parsed.tool}`)) return null;
  const fingerprint = createHash("sha256").update(JSON.stringify(serverConfig)).digest("hex").slice(0, 16);
  return `provider-tool:${providerInstanceId}:${parsed.server}:${parsed.tool}:${fingerprint}`;
}

/** A durable key for any exact tool that sends nothing and drives no computer or phone; null for everything else. */
export function providerToolAllowKey(
  providerInstanceId: string,
  name: string,
  serverConfig: unknown,
): string | null {
  return providerResolvedToolAllowKey(providerInstanceId, providerMcpTool(name), serverConfig);
}

/** Whether `key` is saved for this turn: in the thread's own list, or in its bot's, which Settings → Access shows. A
 * grant reaches every conversation of the bot, one opened before it was saved and one whose own list was reset alike;
 * removing it there takes it from both. */
export function savedToolGrant(key: string | null, ...lists: Array<readonly string[] | undefined>): boolean {
  return key !== null && lists.some((list) => list?.includes(key) === true);
}
