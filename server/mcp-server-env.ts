import { createHash } from "node:crypto";

import type { StdioMcpSpec } from "./contracts.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

export const SERVER_ENV_PREFIX = "OMB_SERVER_ENV_";

/**
 * For an engine that starts every MCP server from one shared environment: `server` with each of its values under a name
 * that belongs to this mount alone, started by the launcher (mcp-env-launcher) that gives it the real names.
 * Security invariant: neither the engine nor another server reads or replaces a value through a name the two share.
 */
export function withOwnEnvNames(mountName: string, server: StdioMcpSpec): StdioMcpSpec {
  const carrier = `${SERVER_ENV_PREFIX}${createHash("sha256").update(mountName).digest("hex").slice(0, 32)}_`;
  return {
    command: process.execPath,
    args: [SPAWNED_PROXIES.mcpEnv, carrier, server.command, ...server.args],
    env: Object.fromEntries(Object.entries(server.env).map(([name, value]) => [`${carrier}${name}`, value])),
  };
}

/** The name a server knows a carried variable by; null for a variable that is no server's own. */
export function carriedEnvName(name: string): string | null {
  return /^OMB_SERVER_ENV_[0-9a-f]{32}_(.+)$/.exec(name)?.[1] ?? null;
}

/** The environment of the server the launcher starts: what the engine gave every server, then its own values. */
export function ownServerEnvironment(carrier: string, source: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const entries = Object.entries(source);
  const own = entries.filter(([name]) => name.startsWith(carrier)).map(([name, value]) => [name.slice(carrier.length), value] as const);
  const sameName = platform === "win32" ? (name: string) => name.toUpperCase() : (name: string) => name;
  const replaced = new Set(["ELECTRON_RUN_AS_NODE", ...own.map(([name]) => sameName(name))]);
  const shared = entries.filter(([name]) => !name.startsWith(SERVER_ENV_PREFIX) && !replaced.has(sameName(name)));
  return Object.fromEntries([...shared, ...own]);
}
