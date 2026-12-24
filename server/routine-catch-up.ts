// What a routine does about the occurrences that came due while nothing could start them (the app closed, the computer
// asleep, a Cloud home off or restarting): the newest one runs late when it is still within the routine's catch-up
// window, and the ones before it close as missed on one row that counts them and says why. A routine that skips what it
// missed closes them all on one row the owner has already seen. Late starts found in one scheduler pass are spread out,
// so a long downtime does not start every routine in the same second.
import { randomUUID } from "node:crypto";

import { runsOnce } from "../shared/limit-reset.ts";
import { intervalHasRestrictions } from "./routine-intervals.ts";
import { codedLine, type RoutineLineKey } from "./routine-lines.ts";
import { isOccurrenceRun } from "./routine-occurrences.ts";
import { codeFirst } from "./routine-check-pacing.ts";
import { routineRunDefinition } from "./routine-run-definition.ts";
import { nextOccurrence, type RoutineSchedule } from "./routine-schedules.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** An occurrence found later than this still runs only if it is the newest; older than this it is missed. */
export const CATCH_UP_MS = 12 * 60 * 60_000;
/** A row made later than this after its time is a late start, for the spreading below. */
export const CATCH_UP_LATE_MS = 2 * 60_000;
/** Late starts made in one pass begin this far apart, over at most this many steps. */
export const CATCH_UP_STAGGER_MS = 15_000;
export const CATCH_UP_STAGGER_STEPS = 40;
/** Occurrences walked one by one before the rest are estimated from their spacing. */
const WALK_LIMIT = 2_000;

type MisfireRoutine = Pick<Routine, "schedule" | "nextRunAt" | "misfire" | "catchUpMaxMinutes">;

/** How late the newest missed occurrence may still run for this routine; null when nothing it missed ever runs. A limit
 * reset is a state, not a moment, so it holds however late the computer wakes. */
export function catchUpWindowMs(routine: Pick<Routine, "schedule" | "misfire" | "catchUpMaxMinutes">): number | null {
  if (routine.schedule.type === "limit_reset") return Infinity;
  if (routine.misfire === "skip") return null;
  return (routine.catchUpMaxMinutes ?? CATCH_UP_MS / 60_000) * 60_000;
}

/** Whether the occurrence this routine is due for still runs now that it was found late. */
export function willCatchUp(routine: MisfireRoutine, now: number): boolean {
  if (routine.misfire !== undefined) return runsDueOccurrence(routine, now);
  return routine.nextRunAt != null && routine.nextRunAt <= now && now - routine.nextRunAt <= (catchUpWindowMs(routine) ?? 0);
}

/** The age limit for the occurrence this routine is due for: its own window when it was found late, the ordinary
 * twelve hours when a pass only got to it late, and none at all for a limit reset, which is a state, not a moment. */
function dueWindowMs(routine: MisfireRoutine, late: boolean, heldUp: boolean): number | null {
  const own = catchUpWindowMs(routine);
  if (own === Infinity) return own;
  return late && !heldUp ? own : CATCH_UP_MS;
}

/** Whether the scheduler runs this routine's due occurrence now, by the rule `planOccurrence` applies: the newest
 * occurrence passed decides, and a pass that only got to it late (`heldUp`) skips nothing. */
export function runsDueOccurrence(routine: MisfireRoutine, now: number, heldUp = false): boolean {
  if (routine.nextRunAt == null || routine.nextRunAt > now) return false;
  const first = routine.nextRunAt, late = now - first > CATCH_UP_LATE_MS;
  const { latest } = late ? passedOccurrences(routine.schedule, first, now) : { latest: first };
  const windowMs = dueWindowMs(routine, late, heldUp);
  if (late && !heldUp && windowMs === null) return false;
  return !(windowMs !== null && now - latest > windowMs);
}

/** A script routine that skips what it missed leaves the occurrence it found late alone, unless the scheduler was at
 * work and only got to it late. A routine with checks never misses: however late, one check reads everything since the
 * last. */
export function skipsLateScript(routine: MisfireRoutine & { script?: unknown }, now: number, heldUp = false): boolean {
  return routine.script !== undefined && routine.misfire === "skip" && routine.nextRunAt != null && now - routine.nextRunAt > CATCH_UP_LATE_MS && !heldUp;
}

type DownWhy = Extract<RoutineLineKey, "routines.server.part.computerOff" | "routines.server.part.cloudDown" | "routines.server.part.heldUp">;
const WHY_WORD: Record<DownWhy, string> = { "routines.server.part.computerOff": "down:computer", "routines.server.part.cloudDown": "down:cloud", "routines.server.part.heldUp": "late" };

/** From the occurrence at `first`, the newest one at or before `now`, and how many there are up to it. Past WALK_LIMIT
 * the count is an estimate. */
export function passedOccurrences(schedule: RoutineSchedule, first: number, now: number): { latest: number; count: number } {
  if (runsOnce(schedule) || schedule.type === "limit_reset" || now <= first) return { latest: first, count: 1 };
  if (schedule.type === "interval" && !intervalHasRestrictions(schedule)) {
    const every = schedule.everyMinutes * 60_000, steps = Math.floor((now - first) / every);
    return { latest: first + steps * every, count: steps + 1 };
  }
  let latest = first, count = 1;
  for (; count < WALK_LIMIT; count += 1) {
    const next = nextOccurrence(schedule, latest);
    if (next === null || next > now) return { latest, count };
    latest = next;
  }
  const spacing = Math.max(60_000, (latest - first) / (count - 1));
  for (let back = 4 * spacing; back <= 4_000 * spacing; back *= 10) {
    let at = nextOccurrence(schedule, Math.max(latest, now - back));
    if (at === null || at > now) continue;
    for (let walked = 0; walked < WALK_LIMIT; walked += 1) {
      const next = nextOccurrence(schedule, at);
      if (next === null || next > now) break;
      at = next;
    }
    return { latest: at, count: count + Math.max(1, Math.round((at - latest) / spacing)) };
  }
  return { latest, count };
}

export interface OccurrencePlan {
  /** The scheduled-for time of the row to make. */
  scheduledFor: number;
  /** The oldest occurrence dealt with: the routine's next run as it was. */
  first: number;
  /** The newest occurrence dealt with: the routine's next run is the first after it. */
  through: number;
  /** How many occurrences this deals with. */
  count: number;
  /** What the row is besides a queued run: nothing, or the fields of a missed row. */
  fields: Partial<RoutineRun>;
  /** The row starts late, so its start is spread out with the pass's other late starts. */
  late: boolean;
  /** The occurrences before the one that runs: one more row, already closed, that counts them. */
  older?: { scheduledFor: number; count: number; fields: Partial<RoutineRun> };
}

function missedFields(count: number, firstAt: number, lastAt: number, why: DownWhy, now: number, told: boolean, windowMs = CATCH_UP_MS): Partial<RoutineRun> {
  const line = !told || count > 1 ? codedLine("error", count > 1 ? "routines.server.missedMany" : "routines.server.missedOne", count > 1 ? { count, why } : { why })
    : windowMs >= 3_600_000 ? codedLine("error", "routines.server.missedTooLate", { why, hours: windowMs / 3_600_000 })
      : codedLine("error", "routines.server.missedTooLateMinutes", { why, minutes: Math.round(windowMs / 60_000) });
  const counts = count > 1 || !told;
  return {
    status: "missed", finishedAt: now, error: line.text, ...line.codes, ...(told ? {} : { seenAt: now }),
    ...(counts ? { skipped: { count, firstAt, lastAt, behind: `${WHY_WORD[why]}:${now}`, ...(told ? { told: true as const } : {}) } } : {}),
  };
}

/** `heldUp`: a scheduler pass ended after the run came due, so the scheduler was at work and only got to it late (it was
 * waiting on another run's start): what it passed over is then said to be that, not a computer asleep or a Cloud down.
 * What to do with the routine's next run, which is due: run it; or, found late, run the newest occurrence passed and
 * close the older ones; or, with the newest too old as well, close them all on one row the owner is told about. A
 * limit reset is a state, not a moment: it still holds however late the computer wakes. */
export function planOccurrence(routine: MisfireRoutine, now: number, cloud: boolean, heldUp = false): OccurrencePlan {
  const first = routine.nextRunAt!, why: DownWhy = heldUp ? "routines.server.part.heldUp" : cloud ? "routines.server.part.cloudDown" : "routines.server.part.computerOff";
  const late = now - first > CATCH_UP_LATE_MS;
  const { latest, count } = late ? passedOccurrences(routine.schedule, first, now) : { latest: first, count: 1 };
  const windowMs = dueWindowMs(routine, late, heldUp);
  // A pass that only got to it late was at work, not a computer that slept: the person asked for none of that to be skipped.
  if (late && !heldUp && windowMs === null) {
    return { scheduledFor: first, first, through: latest, count, late: false, fields: missedFields(count, first, latest, why, now, false) };
  }
  if (windowMs !== null && now - latest > windowMs) {
    return { scheduledFor: first, first, through: latest, count, late: false, fields: missedFields(count, first, latest, why, now, true, windowMs) };
  }
  const before = count > 1 ? lastBefore(routine.schedule, first, latest) : first;
  return {
    scheduledFor: latest, first, through: latest, count, late, fields: {},
    ...(count > 1 ? { older: { scheduledFor: first, count: count - 1, fields: missedFields(count - 1, first, before, why, now, false) } } : {}),
  };
}

/** The occurrence just before `latest`, for the last time an older row stands for; `first` when it cannot be found cheaply. */
function lastBefore(schedule: RoutineSchedule, first: number, latest: number): number {
  if (schedule.type === "interval" && !intervalHasRestrictions(schedule)) return latest - schedule.everyMinutes * 60_000;
  let at = first;
  for (let walked = 0; walked < WALK_LIMIT; walked += 1) {
    const next = nextOccurrence(schedule, at);
    if (next === null || next >= latest) return at;
    at = next;
  }
  return at;
}

/** The start of the `index`th late run made in one pass: the first at once, each next one a step later. */
export function staggered(now: number, index: number): Partial<RoutineRun> {
  const step = index % CATCH_UP_STAGGER_STEPS;
  return step === 0 ? {} : { retryAt: now + step * CATCH_UP_STAGGER_MS };
}

const ACTIVE = new Set<RoutineRun["status"]>(["queued", "running", "waiting"]);

/** After a restore from a backup, with `through` the time until which the schedule it replaced had been alive: every
 * occurrence up to then had its turn before the restore, so none of them runs again. Runs the backup held unfinished
 * are let go, and each routine's occurrences up to then close on one counted row; what came due after `through` is
 * caught up as after any downtime. Returns the rows changed or added. */
export function settleRestored(routines: Routine[], runs: RoutineRun[], through: number | null, now: number, advance: (routine: Routine, past: number) => void): RoutineRun[] {
  if (through === null) return [];
  const changed: RoutineRun[] = [], line = codedLine("error", "routines.server.restored");
  for (const run of runs) {
    if (!ACTIVE.has(run.status) || !isOccurrenceRun(run) || run.scheduledFor > through) continue;
    Object.assign(run, line.codes, { status: "cancelled", attention: undefined, error: line.text, finishedAt: now } satisfies Partial<RoutineRun>);
    if (run.target === "room-goal") run.goalStatus = "stopped";
    changed.push(run);
  }
  for (const routine of routines) {
    if (!routine.enabled || codeFirst(routine) || routine.nextRunAt == null || routine.nextRunAt > through || routine.schedule.type === "limit_reset") continue;
    const first = routine.nextRunAt, { latest, count } = passedOccurrences(routine.schedule, first, through);
    const counted = codedLine("error", "routines.server.restoredMany", { count });
    const row: RoutineRun = {
      id: randomUUID(), routineId: routine.id, ...routineRunDefinition(routine), scheduledFor: first, status: "missed", manual: false, triggerSource: "schedule",
      createdAt: now, finishedAt: now, seenAt: now, error: counted.text, ...counted.codes, skipped: { count, firstAt: first, lastAt: latest, behind: `restored:${through}` },
    };
    runs.push(row);
    advance(routine, latest);
    changed.push(row);
  }
  return changed;
}
