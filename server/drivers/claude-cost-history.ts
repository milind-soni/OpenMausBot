// Each Claude session's last few cost snapshots, so a resumed session's running total is split back into turns.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";

const COST_HISTORY_FILE = join(DATA_DIR, "claude-cost-history.json");
const COST_HISTORY_SESSIONS = 100;
const COST_HISTORY_STATES = 8;

function isCostSnapshot(value: unknown): value is ClaudeCostSnapshot {
  if (!value || typeof value !== "object") return false;
  const { total, models } = value as { total?: unknown; models?: unknown };
  return typeof total === "number" && !!models && typeof models === "object" &&
    Object.values(models).every((counts) => Array.isArray(counts) && (counts.length === 4 || counts.length === 5) && counts.every((n) => typeof n === "number"));
}

export function readCostHistory(): Record<string, ClaudeCostSnapshot[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(COST_HISTORY_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([id, states]) => [id, Array.isArray(states) ? states.filter(isCostSnapshot) : []]));
  } catch {
    return {};
  }
}

export function recordCostState(sessionId: string, state: ClaudeCostSnapshot): void {
  const history = readCostHistory();
  const states = [...(history[sessionId] ?? []), state].slice(-COST_HISTORY_STATES);
  delete history[sessionId];
  history[sessionId] = states;
  const ids = Object.keys(history);
  for (const id of ids.slice(0, Math.max(0, ids.length - COST_HISTORY_SESSIONS))) delete history[id];
  try {
    writeFileAtomic(COST_HISTORY_FILE, JSON.stringify(history), { mode: 0o600, durable: false });
  } catch {}
}

/** A turn's cost from total_cost_usd, which is the process's running total (2.1.282): the growth
 * since `previous`, or the whole figure when the start is unknown or the total went down. */
export function turnCostFromRunningTotal(total: number | null, previous: number | null): number | null {
  if (total === null) return null;
  if (previous === null || total < previous) return total;
  return Number((total - previous).toFixed(10));
}

/** A model's running modelUsage: [input, cache read, cache write, output, cost]. Snapshots written
 * before the per-model cost was kept have four counts. */
export type ClaudeModelCounts = [number, number, number, number, number?];

const tokensOf = (counts: ClaudeModelCounts): [number, number, number, number] => [counts[0], counts[1], counts[2], counts[3]];

/** total_cost_usd and per-model modelUsage from a `result`; both cover the whole session,
 * including what --resume restored. */
export interface ClaudeCostSnapshot {
  total: number;
  models: Record<string, ClaudeModelCounts>;
}

export function claudeCostSnapshot(total: unknown, modelUsage: unknown): ClaudeCostSnapshot | null {
  if (typeof total !== "number" || !Number.isFinite(total)) return null;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const models: ClaudeCostSnapshot["models"] = {};
  if (modelUsage && typeof modelUsage === "object" && !Array.isArray(modelUsage)) {
    for (const [model, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const u = raw as Record<string, unknown>;
      const counts: ClaudeModelCounts = [count(u.inputTokens), count(u.cacheReadInputTokens), count(u.cacheCreationInputTokens), count(u.outputTokens)];
      if (typeof u.costUSD === "number" && Number.isFinite(u.costUSD)) counts.push(u.costUSD);
      models[model] = counts;
    }
  }
  return { total, models };
}

/** The running total a resumed session carried before this process's first turn. On --resume the
 * CLI (2.1.282) restores cost from an earlier state, not always the latest one seen. */
export function restoredCostState(
  earlier: readonly ClaudeCostSnapshot[],
  current: ClaudeCostSnapshot,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): ClaudeCostSnapshot {
  const turn = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output];
  const nothing: ClaudeCostSnapshot = { total: 0, models: {} };
  let exact: ClaudeCostSnapshot | null = null;
  let inside = nothing;
  for (const state of [nothing, ...earlier]) {
    const within = Object.entries(state.models).every(([model, counts]) =>
      tokensOf(counts).every((n, i) => n <= (current.models[model]?.[i] ?? 0)));
    if (!within) continue;
    inside = state;
    const growth = Object.entries(current.models).map(([model, counts]) =>
      tokensOf(counts).map((n, i) => n - (state.models[model]?.[i] ?? 0)));
    const isTurn = (counts: number[]) => counts.every((n, i) => n === turn[i]);
    const summed = turn.map((_, i) => growth.reduce((sum, counts) => sum + counts[i]!, 0));
    if (growth.some(isTurn) || isTurn(summed)) exact = state;
  }
  return exact ?? inside;
}

export function restoredCostBase(
  earlier: readonly ClaudeCostSnapshot[],
  current: ClaudeCostSnapshot,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): number {
  return restoredCostState(earlier, current, usage).total;
}

/** What one process knows about a session's running cost: the total its turns measure from, and the
 * per-model snapshot the current turn measures from and the latest one it saw. */
export interface ClaudeCostRun {
  total: number | null | undefined;
  base?: ClaudeCostSnapshot | null;
  latest: ClaudeCostSnapshot | null;
}

/** Records a `result` frame's session cost snapshot. The process's first frame measures from what
 * --resume restored; a later turn measures from where the last one ended. */
export function noteCostState(
  run: ClaudeCostRun,
  sessionId: string | null,
  total: unknown,
  modelUsage: unknown,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): void {
  const state = claudeCostSnapshot(total, modelUsage);
  if (!state) return;
  if (run.total === undefined) {
    const base = sessionId ? restoredCostState(readCostHistory()[sessionId] ?? [], state, usage) : null;
    run.total = base ? base.total : null;
    run.base = base;
  }
  if (sessionId) recordCostState(sessionId, state);
  run.latest = state;
}

/** The turn's own cost, and the models' shares of it when the turn ran several. Ends the turn's measurement. */
export function settleTurnCost(
  run: ClaudeCostRun,
  total: number | null,
  usage: { input: number; output: number; cachedInput?: number } | undefined,
): { cost: number | null; modelUsage: Record<string, ClaudeModelShare> | null } {
  const cost = turnCostFromRunningTotal(total, run.total ?? null);
  if (total !== null) run.total = total;
  const modelUsage = run.latest ? turnModelShares(run.base ?? null, run.latest, usage, cost) : null;
  if (run.latest) run.base = run.latest;
  run.latest = null;
  return { cost, modelUsage };
}

export interface ClaudeModelShare {
  input: number;
  output: number;
  cachedInput: number;
  costUsd: number | null;
}

/** What each model spent on one turn: its growth since `previous`, with the turn's cost shared out
 * by the models' own reported cost. Null unless two or more models grew and their growth adds up
 * to the turn's reported usage, so a baseline that cannot be trusted leaves the turn on one row. */
export function turnModelShares(
  previous: ClaudeCostSnapshot | null,
  current: ClaudeCostSnapshot,
  usage: { input: number; output: number; cachedInput?: number } | undefined,
  cost: number | null,
): Record<string, ClaudeModelShare> | null {
  if (!usage) return null;
  const shares: Record<string, ClaudeModelShare> = {};
  const weights: Record<string, number> = {};
  let input = 0, output = 0, cachedInput = 0, weight = 0;
  for (const [model, counts] of Object.entries(current.models)) {
    const before = previous?.models[model];
    const grown = tokensOf(counts).map((n, i) => n - (before?.[i] ?? 0));
    if (grown.some((n) => n < 0)) return null;
    if (grown.every((n) => n === 0)) continue;
    if (counts[4] === undefined || (before && before[4] === undefined)) return null;
    const spent = counts[4] - (before?.[4] ?? 0);
    if (spent < 0) return null;
    shares[model] = { input: grown[0]! + grown[1]! + grown[2]!, output: grown[3]!, cachedInput: grown[1]!, costUsd: null };
    weights[model] = spent;
    input += shares[model]!.input;
    output += shares[model]!.output;
    cachedInput += shares[model]!.cachedInput;
    weight += spent;
  }
  const models = Object.keys(shares);
  if (models.length < 2) return null;
  if (input !== usage.input || output !== usage.output || cachedInput !== (usage.cachedInput ?? 0)) return null;
  if (cost === null) return shares;
  if (weight === 0) {
    if (cost !== 0) return null;
    for (const model of models) shares[model]!.costUsd = 0;
    return shares;
  }
  const heaviest = models.reduce((most, model) => (weights[model]! > weights[most]! ? model : most));
  let shared = 0;
  for (const model of models) {
    if (model === heaviest) continue;
    shares[model]!.costUsd = Number((cost * weights[model]! / weight).toFixed(10));
    shared += shares[model]!.costUsd;
  }
  shares[heaviest]!.costUsd = Number((cost - shared).toFixed(10));
  return shares;
}
