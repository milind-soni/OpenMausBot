// What each routine run cost, from the usage ledger, and what a routine would cost over a month at its schedule.
import type { RoutineCosts, RoutineCostSummary, RoutineRunUsage } from "../shared/routine-cost.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { nextCronRuns, type RoutineCronSchedule } from "../shared/routine-schedule.ts";
import { nextOccurrence, type RoutineSchedule } from "./routine-schedules.ts";
import { capTokens, effectiveCaps, type UsageCapsConfig } from "./usage-caps.ts";
import { flushUsageLedger, readUsage, type UsageRow } from "./usage-ledger.ts";

export const COST_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
const WINDOW_MS = COST_WINDOW_DAYS * DAY_MS;
/** A cron with more runs than this in 30 days is counted by its days instead of run by run, which takes seconds. */
const CRON_BATCH = 200;
/** How far back a run still on a card may have booked its usage, as far as the Usage page reads. */
const RUN_USAGE_DAYS = 366;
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
    count = schedule.type === "cron" ? cronRuns(schedule, now, now + WINDOW_MS) : occurrences(schedule, now, now + WINDOW_MS);
    if (counted.size >= COUNTED_KEPT) counted.delete(counted.keys().next().value!);
    counted.set(key, count);
  }
  return count * Math.max(1, routine.botIds?.length ?? 1);
}

function occurrences(schedule: RoutineSchedule, after: number, end: number): number {
  let count = 0;
  for (let at = nextOccurrence(schedule, after); at !== null && at <= end; at = nextOccurrence(schedule, at)) count += 1;
  return count;
}

function cronRuns(schedule: RoutineCronSchedule, after: number, end: number): number {
  const first = nextCronRuns(schedule, after, CRON_BATCH);
  if (first.length < CRON_BATCH || first[first.length - 1]! >= end) return first.filter((at) => at <= end).length;
  const [minute, hour, ...date] = schedule.expression.split(" ");
  // The clock times it runs at on each of its days, from one UTC day that no clock change shortens.
  const day = Date.UTC(2026, 0, 1);
  const listed = (expression: string, most: number) => nextCronRuns({ type: "cron", expression, timeZone: "UTC" }, day - 1, most).filter((at) => at < day + DAY_MS).map((at) => new Date(at));
  const minutes = listed(`${minute} 0 * * *`, 60).map((at) => at.getUTCMinutes());
  const hours = listed(`0 ${hour} * * *`, 24).map((at) => at.getUTCHours());
  const clocks = hours.flatMap((h) => minutes.map((m) => h * 60 + m));
  const clock = new Intl.DateTimeFormat("en-CA", { timeZone: schedule.timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const local = (at: number) => {
    const parts = Object.fromEntries(clock.formatToParts(at).map((part) => [part.type, part.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
  };
  const from = local(after), to = local(end);
  let count = 0;
  for (const noon of nextCronRuns({ ...schedule, expression: `0 12 ${date.join(" ")}` }, after - DAY_MS, COST_WINDOW_DAYS + 3)) {
    const { date: on } = local(noon);
    if (on < from.date || on > to.date) continue;
    count += clocks.filter((at) => (on !== from.date || at > from.minute) && (on !== to.date || at <= to.minute)).length;
  }
  return count;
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

/** The ledger's rows of the last 30 days, and of older runs still in `runs`, for their cards. */
export async function readRoutineUsage(dataDir: string, now: number, runs: readonly Pick<RoutineRun, "scheduledFor">[]): Promise<UsageRow[]> {
  await flushUsageLedger(dataDir);
  const oldest = runs.reduce((from, run) => Math.min(from, run.scheduledFor), now - WINDOW_MS);
  return readUsage(dataDir, { from: new Date(Math.max(oldest, now - RUN_USAGE_DAYS * DAY_MS)), to: new Date(now) });
}

/** `GET /api/routine-costs` for these routines. Every run in `rows` gets its usage; only those that booked it in the
 * last 30 days count toward an average. */
export function routineCosts(
  rows: readonly UsageRow[],
  routines: readonly (Scheduled & Pick<Routine, "id" | "botId">)[],
  now: number,
  caps?: { saved: UsageCapsConfig | undefined; env?: NodeJS.ProcessEnv },
): RoutineCosts {
  const ids = new Set(routines.map((routine) => routine.id));
  const used = (from: readonly UsageRow[]) => [...runUsage(from)].filter(([, run]) => ids.has(run.routineId) && (run.costUsd !== null || run.tokens > 0));
  const costs: RoutineCosts = { runs: {}, routines: {} };
  for (const [runId, { tokens, costUsd }] of used(rows)) costs.runs[runId] = { tokens, costUsd };
  const recent = used(rows.filter((row) => Date.parse(row.at) >= now - WINDOW_MS));
  for (const routine of routines) {
    const summary = routineCostSummary(routine, recent.flatMap(([, run]) => run.routineId === routine.id ? [run] : []), now, caps);
    if (summary) costs.routines[routine.id] = summary;
  }
  return costs;
}
