import { join } from "node:path";

import { MCP_CLOCK_ENV, readMcpClock } from "../mcp-start-clock.ts";
import { mcpKindOf } from "../perf/engine-start.ts";

/** Names the folder the process's tool servers note their first listing in; set on the process's own environment,
 * which the launch key leaves out, so a warm process is still taken. */
export function withMcpClock(env: NodeJS.ProcessEnv, privateDir: string | null): string | null {
  if (!privateDir) return null;
  const dir = join(privateDir, "mcp-clock");
  env[MCP_CLOCK_ENV] = dir;
  return dir;
}

/** A process started for its turn, at its first `init`: how long it took and when each tool server had listed, a
 * person's own servers by kind only. */
export function claudeStartup(spawnedAt: number, clockDir: string | null, now: () => number = Date.now): { initMs: number; mcp?: Array<{ server: string; ms: number }> } {
  const mcp = (clockDir ? readMcpClock(clockDir, spawnedAt) : []).map(({ server, ms }) => ({ server: mcpKindOf(server), ms }));
  return { initMs: Math.max(0, Math.round(now() - spawnedAt)), ...(mcp.length ? { mcp } : {}) };
}

/** A copy of the environment for a process forked later from this one's settings, which must not note into its folder. */
export function withoutMcpClock(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [MCP_CLOCK_ENV]: _clock, ...rest } = env;
  return rest;
}
