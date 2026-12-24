// When each tool server of an engine process first answered its tool list. The engine's process passes its environment
// to the stdio servers it starts (Claude Code 2.1.337), so one folder named there reaches every server OpenMausBot
// runs; each writes one small file the first time it lists its tools, and the driver reads the folder once the engine
// reports its servers connected. A server that cannot write (a read-only sandbox), or outlives the process's private
// folder, is simply not timed.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MCP_CLOCK_ENV = "OMB_MCP_CLOCK_DIR";
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const MOST = 64;

const noted = new Set<string>();

/** This process answered its first `tools/list` as `server`: written once, never throws. */
export function noteToolsListed(server: string, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now): void {
  const dir = env[MCP_CLOCK_ENV];
  if (!dir || noted.has(server) || !NAME.test(server)) return;
  noted.add(server);
  try {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    writeFileSync(join(dir, `${server}.${process.pid}.json`), JSON.stringify({ server, at: now() }), { mode: 0o600 });
  } catch {}
}

/** Each server's first listing, in ms after `since`: the earliest per server, at most MOST of them. */
export function readMcpClock(dir: string, since: number): Array<{ server: string; ms: number }> {
  const first = new Map<string, number>();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((name) => name.endsWith(".json")).slice(0, MOST); } catch { return []; }
  for (const name of names) {
    try {
      const { server, at } = JSON.parse(readFileSync(join(dir, name), "utf8")) as { server?: unknown; at?: unknown };
      if (typeof server !== "string" || !NAME.test(server) || typeof at !== "number" || !Number.isFinite(at)) continue;
      const ms = Math.max(0, Math.round(at - since));
      first.set(server, Math.min(first.get(server) ?? Infinity, ms));
    } catch {}
  }
  return [...first].map(([server, ms]) => ({ server, ms }));
}
