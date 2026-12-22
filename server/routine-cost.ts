// What each routine run cost, from the usage ledger, and what a routine would cost over a month at its schedule.
import type { RoutineCosts, RoutineCostSummary, RoutineRunUsage } from "../shared/routine-cost.ts";
import type { Routine } from "./routines.ts";
import { nextCronRuns } from "../shared/routine-schedule.ts";
import { nextOccurrence, type RoutineSchedule } from "./routine-schedules.ts";
import { capTokens, effectiveCaps, type UsageCapsConfig } from "./usage-caps.ts";
import { flushUsageLedger, readUsage, type UsageRow } from "./usage-ledger.ts";

export const COST_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
const WINDOW_MS = COST_WINDOW_DAYS * DAY_MS;
/** A schedule busier than this in 30 days (every few minutes) is counted on its first runs and scaled up. */
const SAMPLE = 200;
const CRON_BATCH = 40;
const HOUR_MS = 60 * 60_000;
/** Each schedule's count for the hour it was made in: the routine list is asked for often. */
const counted = new Map<string, number>();
const COUNTED_KEPT = 500;

const price = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Each run's tokens and dollars, by run id, from the ledger rows its turns booked. */
export function runUsage(rows: readonly UsageRow[]): Map<string, RoutineRunUsage & { routineId: string }> {
  const runs = new Map<string, RoutineRunUsage & { routineId: string }>();
  for (const row of rows) {
    const trigger = row.trigger;
    if (trigger.kind !== "routine" || !trigger.runId || !trigger.routineId) continue;
    let run = runs.get(trigger.runId);
    if (!run) {
      run = { routineId: trigger.routineId, tokens: 0, costUsd: null };
      runs.set(trigger.runId, run);
    }
    run.tokens += capTokens(row);
    const cost = price(row.costUsd);
    if (cost !== null) run.costUsd = (run.costUsd ?? 0) + cost;
  }
  return runs;
}

type Scheduled = Pick<Routine, "enabled" | "schedule" | "checks" | "script" | "botIds">;

/** How many runs the schedule starts in the 30 days after `now`; null when it has no steady cadence to project. */
export function runsPerMonth(routine: Scheduled, now: number): number | null {
  const { schedule } = routine;
  if (!routine.enabled || schedule.type === "once" || schedule.type === "limit_reset") return null;
  if (routine.checks?.length || routine.script) return null;
  const key = `${Math.floor(now / HOUR_MS)}|${JSON.stringify(schedule)}`;
  let count = counted.get(key);
  if (count === undefined) {
    const times = upcoming(schedule, now, now + WINDOW_MS);
    count = times.length < SAMPLE ? times.length : Math.round(SAMPLE * WINDOW_MS / Math.max(1, times[SAMPLE - 1]! - now));
    if (counted.size >= COUNTED_KEPT) counted.delete(counted.keys().next().value!);
    counted.set(key, count);
  }
  return count * Math.max(1, routine.botIds?.length ?? 1);
}

/** The schedule's runs after `after` up to `end`, at most SAMPLE of them. */
function upcoming(schedule: RoutineSchedule, after: number, end: number): number[] {
  const times: number[] = [];
  if (schedule.type === "cron") {
    for (let from = after; times.length < SAMPLE;) {
      const batch = nextCronRuns(schedule, from, CRON_BATCH);
      for (const at of batch) if (at <= end && times.length < SAMPLE) times.push(at);
      if (batch.length < CRON_BATCH || batch[batch.length - 1]! >= end) break;
      from = batch[batch.length - 1]!;
    }
    return times;
  }
  for (let at = nextOccurrence(schedule, after); at !== null && at <= end && times.length < SAMPLE; at = nextOccurrence(schedule, at)) times.push(at);
  return times;
}

/** The smallest monthly dollar cap a routine's runs count against: the server's, or one of its bots' scaled to that
 * bot's share of the runs. */
function monthlyCap(routine: Pick<Routine, "botId" | "botIds">, caps: UsageCapsConfig | undefined, env: NodeJS.ProcessEnv): number | null {
  const effective = effectiveCaps(caps, env);
  const bots = routine.botIds?.length ? routine.botIds : [routine.botId];
  const limits = [effective.server.monthlyUsd, ...bots.map((botId) => {
    const limit = effective.bots[botId]?.monthlyUsd;
    return limit === undefined ? undefined : limit * bots.length;
  })].filter((limit): limit is number => typeof limit === "number" && limit > 0);
  return limits.length ? Math.min(...limits) : null;
}

export function routineCostSummary(
  routine: Scheduled & Pick<Routine, "botId">,
  runs: readonly RoutineRunUsage[],
  now: number,
  caps?: { saved: UsageCapsConfig | undefined; env?: NodeJS.ProcessEnv },
): RoutineCostSummary | null {
  const priced = runs.flatMap((run) => run.costUsd === null ? [] : [run.costUsd]);
  if (!priced.length) return null;
  const perRunUsd = priced.reduce((sum, cost) => sum + cost, 0) / priced.length;
  const summary: RoutineCostSummary = { runs: priced.length, perRunUsd };
  const count = runsPerMonth(routine, now);
  if (count === null) return summary;
  summary.monthlyUsd = perRunUsd * count;
  const cap = caps ? monthlyCap(routine, caps.saved, caps.env ?? process.env) : null;
  if (cap !== null && summary.monthlyUsd > cap) summary.overCap = true;
  return summary;
}

/** The ledger's rows from the last 30 days, read for `routineCosts`. */
export const costWindow = (now: number): { from: Date; to: Date } => ({ from: new Date(now - WINDOW_MS), to: new Date(now) });

export async function readRoutineUsage(dataDir: string, now: number): Promise<UsageRow[]> {
  await flushUsageLedger(dataDir);
  return readUsage(dataDir, costWindow(now));
}

/** `GET /api/routines` → `costs` for these routines, from the ledger rows of `costWindow`. `caps` only for the owner. */
export function routineCosts(
  rows: readonly UsageRow[],
  routines: readonly (Scheduled & Pick<Routine, "id" | "botId">)[],
  now: number,
  caps?: { saved: UsageCapsConfig | undefined; env?: NodeJS.ProcessEnv },
): RoutineCosts {
  const ids = new Set(routines.map((routine) => routine.id));
  const byRoutine = new Map<string, RoutineRunUsage[]>();
  const costs: RoutineCosts = { runs: {}, routines: {} };
  for (const [runId, { routineId, ...usage }] of runUsage(rows)) {
    if (!ids.has(routineId) || (usage.costUsd === null && usage.tokens === 0)) continue;
    costs.runs[runId] = usage;
    const list = byRoutine.get(routineId);
    if (list) list.push(usage); else byRoutine.set(routineId, [usage]);
  }
  for (const routine of routines) {
    const summary = routineCostSummary(routine, byRoutine.get(routine.id) ?? [], now, caps);
    if (summary) costs.routines[routine.id] = summary;
  }
  return costs;
}
