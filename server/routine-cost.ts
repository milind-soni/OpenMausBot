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
/** A run whose turns began up to this long before the window still counts its whole cost toward an average. */
const RUN_SPAN_MS = DAY_MS;
/** How far from a local noon its day can start or end, with a clock change that day. */
const HALF_DAY_MS = 14 * 60 * 60_000;
/** Each schedule's count, kept while no run leaves or enters the window: the routine list is asked for often. */
const counted = new Map<string, { from: number; until: number; count: number }>();
const COUNTED_KEPT = 500;

const price = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Each run's tokens and dollars, by run id, from the ledger rows its turns booked. */
export function runUsage(rows: readonly UsageRow[]): Map<string, LedgerRun> {
  const runs = new Map<string, LedgerRun>();
  for (const row of rows) {
    const trigger = row.trigger;
    if (trigger.kind !== "routine" || !trigger.runId || !trigger.routineId) continue;
    let run = runs.get(trigger.runId);
    if (!run) {
      run = { routineId: trigger.routineId, botId: row.botId, tokens: 0, costUsd: null, costByBot: new Map() };
      runs.set(trigger.runId, run);
    }
    run.tokens += capTokens(row);
    const cost = price(row.costUsd);
    if (cost === null) continue;
    run.costUsd = (run.costUsd ?? 0) + cost;
    run.costByBot.set(row.botId, (run.costByBot.get(row.botId) ?? 0) + cost);
  }
  return runs;
}

/** `botId` booked the run's first turn; a room's run has a cost for each bot that spoke. */
type LedgerRun = RoutineRunUsage & { routineId: string; botId: string; costByBot: Map<string, number> };
type Scheduled = Pick<Routine, "enabled" | "schedule" | "checks" | "script" | "botIds">;
type Projected = Scheduled & Pick<Routine, "botId"> & Partial<Pick<Routine, "target">>;

/** How many runs the schedule starts in the 30 days after `now`; null when it has no steady cadence to project. */
export function runsPerMonth(routine: Scheduled, now: number): number | null {
  const count = scheduledRuns(routine, now);
  return count === null ? null : count * Math.max(1, routine.botIds?.length ?? 1);
}

/** The schedule's runs in the 30 days after `now`, for one bot. */
function scheduledRuns(routine: Scheduled, now: number): number | null {
  const { schedule } = routine;
  if (!routine.enabled || schedule.type === "once" || schedule.type === "limit_reset") return null;
  if (routine.checks?.length || routine.script) return null;
  const key = JSON.stringify(schedule);
  let kept = counted.get(key);
  if (!kept || now < kept.from || now >= kept.until) {
    const end = now + WINDOW_MS;
    const next = (after: number) => (schedule.type === "cron" ? nextCronRuns(schedule, after, 1)[0] : nextOccurrence(schedule, after)) ?? Infinity;
    const count = schedule.type === "cron" ? cronRuns(schedule, now, end) : occurrences(schedule, now, end);
    kept = { from: now, until: Math.min(next(now), next(end) - WINDOW_MS), count };
    counted.delete(key);
    if (counted.size >= COUNTED_KEPT) counted.delete(counted.keys().next().value!);
    counted.set(key, kept);
  }
  return kept.count;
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
  const parts = (at: number) => Object.fromEntries(clock.formatToParts(at).map((part) => [part.type, part.value]));
  const local = (at: number) => {
    const { year, month, day, hour, minute } = parts(at);
    return { date: `${year}-${month}-${day}`, minute: Number(hour) * 60 + Number(minute) };
  };
  const offset = (at: number) => {
    const { year, month, day, hour, minute } = parts(at);
    return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) - (at - (at % 60_000));
  };
  // Croner runs a clock time that a change skips at its old-offset instant, past the gap, and a repeated one only at
  // its first instant.
  const changeDay = (on: string, noon: number) => {
    let early = noon - HALF_DAY_MS, late = noon + HALF_DAY_MS;
    const was = offset(early), becomes = offset(late);
    while (late - early > 60_000) {
      const mid = early + Math.floor((late - early) / 120_000) * 60_000;
      if (offset(mid) === was) early = mid;
      else late = mid;
    }
    const midnight = Date.parse(`${on}T00:00:00Z`);
    const instants = new Set(clocks.map((minute) => {
      const wall = midnight + minute * 60_000;
      return wall - was < late || wall - becomes < late ? wall - was : wall - becomes;
    }));
    return [...instants].filter((at) => at > after && at <= end).length;
  };
  const from = local(after), to = local(end);
  let count = 0;
  for (const noon of nextCronRuns({ ...schedule, expression: `0 12 ${date.join(" ")}` }, after - DAY_MS, COST_WINDOW_DAYS + 3)) {
    const { date: on } = local(noon);
    if (on < from.date || on > to.date) continue;
    if (offset(noon - HALF_DAY_MS) !== offset(noon + HALF_DAY_MS)) count += changeDay(on, noon);
    else count += clocks.filter((at) => (on !== from.date || at > from.minute) && (on !== to.date || at <= to.minute)).length;
  }
  return count;
}

/** Whether the projection passes the server's monthly dollar cap, or a bot's share passes that bot's own. */
function overCap(monthlyUsd: number, byBot: ReadonlyMap<string, number>, caps: UsageCapsConfig | undefined, env: NodeJS.ProcessEnv): boolean {
  const effective = effectiveCaps(caps, env);
  const passes = (projected: number, limit: number | undefined) => limit !== undefined && limit > 0 && projected > limit;
  return passes(monthlyUsd, effective.server.monthlyUsd) || [...byBot].some(([botId, projected]) => passes(projected, effective.bots[botId]?.monthlyUsd));
}

/** What each speaker of a room routine would cost over `count` runs, from its own turns in `runs`. */
function speakerCosts(runs: readonly Pick<LedgerRun, "costByBot">[], count: number): Map<string, number> {
  const byBot = new Map<string, number>();
  for (const { costByBot } of runs) {
    for (const [botId, cost] of costByBot) byBot.set(botId, (byBot.get(botId) ?? 0) + (cost / runs.length) * count);
  }
  return byBot;
}

/** A bot routine's run belongs to the bot that booked it, and a bot with no priced runs yet is projected at the
 * routine's average. A room routine's run is shared by its speakers, each projected from its own turns. */
export function routineCostSummary(
  routine: Projected,
  runs: readonly (RoutineRunUsage & Partial<Pick<LedgerRun, "botId" | "costByBot">>)[],
  now: number,
  caps?: { saved: UsageCapsConfig | undefined; env?: NodeJS.ProcessEnv },
): RoutineCostSummary | null {
  const priced = runs.flatMap((run) => run.costUsd === null ? [] : [{ botId: run.botId, costUsd: run.costUsd, costByBot: run.costByBot ?? new Map<string, number>() }]);
  if (!priced.length) return null;
  const average = (of: readonly { costUsd: number }[]) => of.reduce((sum, run) => sum + run.costUsd, 0) / of.length;
  const perRunUsd = average(priced);
  const summary: RoutineCostSummary = { runs: priced.length, perRunUsd };
  const count = scheduledRuns(routine, now);
  if (count === null) return summary;
  const inRoom = routine.target !== undefined && routine.target !== "bot";
  const byBot = inRoom ? speakerCosts(priced, count) : new Map((routine.botIds?.length ? routine.botIds : [routine.botId]).map((botId) => {
    const own = priced.filter((run) => run.botId === botId);
    return [botId, (own.length ? average(own) : perRunUsd) * count] as const;
  }));
  summary.monthlyUsd = [...byBot.values()].reduce((sum, projected) => sum + projected, 0);
  if (caps && overCap(summary.monthlyUsd, byBot, caps.saved, caps.env ?? process.env)) summary.overCap = true;
  return summary;
}

/** The ledger's rows of the last 30 days, and of older runs still in `runs`, for their cards. */
export async function readRoutineUsage(dataDir: string, now: number, runs: readonly Pick<RoutineRun, "scheduledFor">[]): Promise<UsageRow[]> {
  await flushUsageLedger(dataDir);
  const oldest = runs.reduce((from, run) => Math.min(from, run.scheduledFor), now - WINDOW_MS - RUN_SPAN_MS);
  return readUsage(dataDir, { from: new Date(oldest), to: new Date(now) });
}

/** `GET /api/routine-costs` for these routines and runs. Each run of a listed routine, and each listed run of a deleted
 * one, gets its usage; a run's whole cost counts toward an average when it booked a turn in the last 30 days. */
export function routineCosts(
  rows: readonly UsageRow[],
  routines: readonly (Projected & Pick<Routine, "id">)[],
  runs: readonly Pick<RoutineRun, "id">[],
  now: number,
  caps?: { saved: UsageCapsConfig | undefined; env?: NodeJS.ProcessEnv },
): RoutineCosts {
  const routineIds = new Set(routines.map((routine) => routine.id));
  const runIds = new Set(runs.map((run) => run.id));
  const used = [...runUsage(rows)].filter(([, run]) => run.costUsd !== null || run.tokens > 0);
  const costs: RoutineCosts = { runs: {}, routines: {} };
  for (const [runId, { routineId, tokens, costUsd }] of used) {
    if (routineIds.has(routineId) || runIds.has(runId)) costs.runs[runId] = { tokens, costUsd };
  }
  const recentIds = new Set(rows.flatMap((row) => row.trigger.kind === "routine" && row.trigger.runId && Date.parse(row.at) >= now - WINDOW_MS ? [row.trigger.runId] : []));
  const recent = used.flatMap(([runId, run]) => recentIds.has(runId) ? [run] : []);
  for (const routine of routines) {
    const summary = routineCostSummary(routine, recent.filter((run) => run.routineId === routine.id), now, caps);
    if (summary) costs.routines[routine.id] = summary;
  }
  return costs;
}
