// A completed turn's settled usage record, POSTed once to the callback `postTurnHook` in config.json names. The ledger
// never waits for the callback and never fails on it.
import { z } from "zod";
import type { TraceStatus } from "../shared/usage-trace.ts";
import type { AppConfig } from "./config.ts";
import type { CostSource } from "./model-prices.ts";
import { costSourceOf, firstInTurn, type UsageBilling, type UsageRow } from "./usage-ledger.ts";

/** The JSON body of a post-turn hook call: one settled turn's usage row, every field always present, `null` where the
 * row has none. */
export interface SettledTurnUsage {
  botId: string;
  threadId: string;
  turnId: string;
  /** A routine run's id: the ledger row's `trigger.runId`. */
  runId: string | null;
  usageStatus: "complete";
  input: number;
  cachedInput: number | null;
  output: number;
  reasoning: number | null;
  costUsd: number | null;
  costSource: CostSource | null;
  billing: UsageBilling | null;
  model: string;
  driverKind: string;
  outcome: { status: TraceStatus; reason?: string } | null;
}

export interface PostTurnHookDeps {
  config(): AppConfig["postTurnHook"];
  /** Off the grid stops the delivery: the choice applies to every turn settled after it is made. */
  offTheGrid?(): boolean;
  log(line: string): void;
  fetch?: typeof fetch;
}

/** `config.json` → `postTurnHook`. Each turn whose usage settles as `complete` is POSTed once to `url`, as JSON: botId,
 * threadId, turnId, runId (a routine run's id), usageStatus, input, cachedInput, output, reasoning, costUsd, costSource,
 * billing, model, driverKind and outcome. The ledger never waits for the answer, and a call that fails is only logged. */
export const postTurnHookSchema = z.object({
  url: z.string().url(),
  /** How long one call may take before it is given up; five seconds when absent. */
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
}).strict();

const DEFAULT_TIMEOUT_MS = 5_000;
const TURNS_REMEMBERED = 5_000;

export function createPostTurnHook(deps: PostTurnHookDeps) {
  const settled = new Set<string>();
  /** Deliveries in flight and the ledger writes they wait for: a shutdown drains them, so a callback whose row is
   * already written is not lost to the process exiting. */
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>): void => {
    const tracked = work.catch(() => undefined);
    pending.add(tracked);
    void tracked.finally(() => { pending.delete(tracked); });
  };
  const turnSettled = (row: UsageRow): void => {
    const hook = deps.config();
    const usage = settledUsage(row);
    if (!hook || !usage || deps.offTheGrid?.() || !firstInTurn(settled, row)) return;
    if (settled.size > TURNS_REMEMBERED) settled.delete(settled.keys().next().value!);
    track(deliver(hook, usage, deps));
  };
  return {
    turnSettled,
    /** A turn's callback once its ledger row has landed. Tracked from here, so a drain that starts while the write is
     * still queued waits for the callback it will start. */
    settleWhen(landed: Promise<boolean>, row: UsageRow): void {
      track(landed.then((ok) => { if (ok) turnSettled(row); }));
    },
    /** Waits for every callback started or still waiting on its ledger write; the caller's deadline bounds the wait. */
    async drain(): Promise<void> {
      while (pending.size) await Promise.allSettled(pending);
    },
  };
}

function settledUsage(row: UsageRow): SettledTurnUsage | null {
  if (row.usageStatus !== "complete" || !row.turnId) return null;
  return {
    botId: row.botId,
    threadId: row.threadId,
    turnId: row.turnId,
    runId: row.trigger.kind === "routine" ? row.trigger.runId ?? null : null,
    usageStatus: row.usageStatus,
    input: row.input,
    cachedInput: row.cachedInput ?? null,
    output: row.output,
    reasoning: row.reasoning ?? null,
    costUsd: row.costUsd,
    costSource: costSourceOf(row),
    billing: row.billing ?? null,
    model: row.model,
    driverKind: row.driverKind,
    outcome: row.outcome ?? null,
  };
}

async function deliver(hook: NonNullable<AppConfig["postTurnHook"]>, usage: SettledTurnUsage, deps: PostTurnHookDeps): Promise<void> {
  try {
    const response = await (deps.fetch ?? fetch)(hook.url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(usage),
      signal: AbortSignal.timeout(hook.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) deps.log(`post-turn hook: turn ${usage.turnId} of ${usage.threadId} was answered with ${response.status}`);
  } catch (error) {
    deps.log(`post-turn hook: turn ${usage.turnId} of ${usage.threadId} failed (${error instanceof Error ? error.message : "unknown"})`);
  }
}
