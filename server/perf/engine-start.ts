// How a turn's engine got to its first token: a fixed name per stage and per kind of tool server. Numbers and fixed
// codes only; a person's own MCP server is counted under "custom", never by the name they gave it.
import { exactQuantile, type PhaseStats } from "./phases.ts";

/**
 * `driver`: from the turn's setup ending to the engine announcing the turn (loading the engine's SDK, starting its
 * process). `init`: from the engine's process starting to it reporting its tool servers connected. `firstToken`: from
 * the turn starting to the model's first text or thinking. `sendToFirstToken`: from the person's message arriving to
 * that first token, all of it. `mcpSlowest`: the slowest tool server's start, from the engine's process starting.
 */
export const START_STEPS = ["driver", "init", "firstToken", "sendToFirstToken", "mcpSlowest"] as const;
export type StartStep = (typeof START_STEPS)[number];

/** `cold`: a new engine process for this turn. `warm`: the conversation's process kept from its last turn.
 * `prestarted`: a process started before the message, taken by this turn. */
export const ENGINE_STARTS = ["cold", "warm", "prestarted"] as const;
export type EngineStartKind = (typeof ENGINE_STARTS)[number];

/** Tool servers by kind: OpenMausBot's own by their fixed names, connected apps, and everything a person added. */
export const MCP_KINDS = ["agents", "phone", "data", "device", "email", "browser", "computer", "composio", "dweb", "custom"] as const;
export type McpKind = (typeof MCP_KINDS)[number];
const OWN_KINDS: ReadonlySet<string> = new Set(MCP_KINDS);

export const mcpKindOf = (server: string): McpKind => (OWN_KINDS.has(server) ? (server as McpKind) : "custom");

export type StartMs = Partial<Record<StartStep, number>> & { how?: EngineStartKind; mcp?: Partial<Record<McpKind, number>> };
export type StartStats = Partial<Record<StartStep, PhaseStats>> & { how?: Partial<Record<EngineStartKind, number>>; mcp?: Partial<Record<McpKind, PhaseStats>> };

const whole = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), 1e10) : undefined;

/** A server's start time per kind, the slowest of a kind kept; anything malformed left out. */
export function mcpStartsOf(entries: ReadonlyArray<{ server: string; ms: number }>): Partial<Record<McpKind, number>> {
  const out: Partial<Record<McpKind, number>> = {};
  for (const { server, ms } of entries) {
    const value = whole(ms);
    if (value === undefined || typeof server !== "string") continue;
    const kind = mcpKindOf(server);
    out[kind] = Math.max(out[kind] ?? 0, value);
  }
  return out;
}

/** Start timings from outside (the saved file, an engine's event): known names with whole, non-negative numbers only. */
export function parseStartMs(value: unknown): StartMs | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>, out: StartMs = {};
  for (const step of START_STEPS) {
    const ms = whole(Object.hasOwn(raw, step) ? raw[step] : undefined);
    if (ms !== undefined) out[step] = ms;
  }
  if ((ENGINE_STARTS as readonly unknown[]).includes(raw.how)) out.how = raw.how as EngineStartKind;
  if (raw.mcp && typeof raw.mcp === "object") {
    const mcp: Partial<Record<McpKind, number>> = {};
    for (const kind of MCP_KINDS) {
      const ms = whole(Object.hasOwn(raw.mcp, kind) ? (raw.mcp as Record<string, unknown>)[kind] : undefined);
      if (ms !== undefined) mcp[kind] = ms;
    }
    if (Object.keys(mcp).length) out.mcp = mcp;
  }
  return Object.keys(out).length ? out : undefined;
}

const statsOf = (values: number[]): PhaseStats => {
  const sorted = values.sort((left, right) => left - right);
  return { p50: exactQuantile(sorted, 0.5), p95: exactQuantile(sorted, 0.95), max: sorted.at(-1)!, n: sorted.length };
};

export function startStatsOf(turns: ReadonlyArray<{ start?: StartMs }>): StartStats {
  const stats: StartStats = {};
  for (const step of START_STEPS) {
    const values = turns.flatMap((turn) => (turn.start?.[step] === undefined ? [] : [turn.start[step]]));
    if (values.length) stats[step] = statsOf(values);
  }
  const how: Partial<Record<EngineStartKind, number>> = {};
  for (const turn of turns) if (turn.start?.how) how[turn.start.how] = (how[turn.start.how] ?? 0) + 1;
  if (Object.keys(how).length) stats.how = how;
  const mcp: Partial<Record<McpKind, PhaseStats>> = {};
  for (const kind of MCP_KINDS) {
    const values = turns.flatMap((turn) => (turn.start?.mcp?.[kind] === undefined ? [] : [turn.start.mcp[kind]]));
    if (values.length) mcp[kind] = statsOf(values);
  }
  if (Object.keys(mcp).length) stats.mcp = mcp;
  return stats;
}
