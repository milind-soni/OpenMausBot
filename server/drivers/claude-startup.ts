import { join } from "node:path";

import { settledWithin } from "../auto-vm-claims.ts";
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

/** How long a message waits for the launch of the turn it was sent into. One that takes longer is stuck: the queue takes the message. */
const LAUNCH_WAIT_MS = 5_000;

/** The launches of turns under way, by thread: a launch reads the turn's folder, and messages and a Stop arrive meanwhile. */
export function turnLaunches(waitMs = LAUNCH_WAIT_MS) {
  const launches = new Map<string, { launch: Promise<unknown>; stopped: boolean }>();
  return {
    track<T>(threadId: string, launch: Promise<T>): Promise<T> {
      const over = () => { if (launches.get(threadId)?.launch === launch) launches.delete(threadId); };
      launches.set(threadId, { launch, stopped: false });
      void launch.then(over, over);
      return launch;
    },
    stop(threadId: string): void {
      const under = launches.get(threadId);
      if (under) under.stopped = true;
    },
    /** Waits for this thread's launch, if one is under way, at most `waitMs`. False when its turn was stopped meanwhile. */
    async settled(threadId: string): Promise<boolean> {
      const under = launches.get(threadId);
      if (!under) return true;
      await settledWithin(under.launch, waitMs);
      return !under.stopped;
    },
  };
}
