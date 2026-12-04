// When routines next need this machine: the desktop's keep-awake (`wakeHold`) and a Cloud home's sleep check
// (server/cloud-power.ts). Pure over RoutineManager's routines and runs.
import type { Routine, RoutineRun } from "./routines.ts";
import { runLimitAt } from "./routine-bounds.ts";

type Due = Pick<Routine, "enabled" | "nextRunAt" | "checks" | "wakeAt" | "checkedAt"> & Partial<Pick<Routine, "id" | "createdAt">>;
type Run = Pick<RoutineRun, "status" | "retryAt">;
type Ended = Run & Partial<Pick<RoutineRun, "routineId" | "finishedAt">>;
const startsLater = (run: Run, now: number) => run.status === "queued" && (run.retryAt ?? 0) > now;
/** Every time a run is due: enabled routines' next runs and queued runs' retries. A routine with checks counts only the
 * next time they have something to do on time (`checksDue`). */
const dueTimes = <R extends Due>(routines: readonly R[], runs: readonly Run[], now: number, checksDue: (routine: R) => number | undefined) =>
  [...routines.filter((routine) => routine.enabled).map((routine) => routine.checks ? checksDue(routine) : routine.nextRunAt),
    ...runs.filter((run) => startsLater(run, now)).map((run) => run.retryAt)].filter((at): at is number => typeof at === "number");

/** The longest a sleeping Cloud home leaves its routines' checks unread. */
export const CHECK_WAKE_MS = 60 * 60_000;
/** On the desktop, plain checks run whenever the computer is awake and never keep it awake. */
const meetingsDue = (routine: Due) => routine.wakeAt;
const ENDED = new Set(["completed", "failed", "missed"]);
/** Runs end only while the home is awake, so a "runs" check has something to read after a sleep only when another routine's
 * run ended since its last check. */
const runsToRead = (routine: Due, runs: readonly Ended[]) => Boolean(routine.checks?.includes("runs")) && runs.some((run) =>
  run.routineId !== routine.id && ENDED.has(run.status) && (run.finishedAt ?? 0) > (routine.checkedAt ?? routine.createdAt ?? 0));
/** A Cloud home also wakes an hour after the last check, never before the routine's next check, while something its checks
 * read can change in the meantime (`readsAsleep`, `runsToRead`). A check that ran without a checked time (trouble, or a run
 * it queued) counts from now, so it can never hold the home awake. */
const cloudChecksDue = <R extends Due>(now: number, runs: readonly Ended[], readsAsleep: (routine: R) => boolean) => (routine: R) => {
  if (routine.nextRunAt == null || !routine.checks?.length || !(readsAsleep(routine) || runsToRead(routine, runs))) return routine.wakeAt;
  const hourly = (routine.checkedAt ?? now) + CHECK_WAKE_MS;
  const retried = hourly <= now && routine.nextRunAt > now;
  return Math.min(routine.wakeAt ?? Infinity, Math.max(retried ? now + CHECK_WAKE_MS : hourly, routine.nextRunAt));
};

/** Hold the desktop awake: a run that started (or waits on a person), or one due within the horizon. */
export function wakeHoldOf(routines: readonly Due[], runs: readonly Run[], now: number, horizonMs: number): { hold: boolean; reason?: "running" | "due"; at?: number } {
  if (runs.some((run) => ["queued", "running", "waiting"].includes(run.status) && !startsLater(run, now))) return { hold: true, reason: "running" };
  const due = dueTimes(routines, runs, now, meetingsDue).filter((at) => at <= now + horizonMs).sort((a, b) => a - b)[0];
  return due === undefined ? { hold: false } : { hold: true, reason: "due", at: due };
}

/** A Cloud home's sleep check: a run queued to start now, or running, keeps it awake. One waiting for a person does
 * not: their answer wakes the home. */
export const activeRunsOf = (runs: readonly Run[], now: number) => runs.some((run) => run.status === "running" || (run.status === "queued" && !startsLater(run, now)));

/** The earliest time a run is due; null when none. */
export function nextDueOf<R extends Due>(routines: readonly R[], runs: readonly Ended[], now: number, readsAsleep: (routine: R) => boolean = () => true): number | null {
  const due = dueTimes(routines, runs, now, cloudChecksDue(now, runs, readsAsleep));
  return due.length ? Math.min(...due) : null;
}

type Started = Run & Pick<RoutineRun, "startedAt" | "timeoutMinutes" | "waitedMs" | "workedMs" | "asked" | "target">;
/** When this process's scheduler next has work: a routine's next run, or its checks once `checksFrom` has passed; a queued
 * run (now, or its retry); a started run reaching its limit (routine-bounds.ts). `skip` leaves out routines whose target is gone. */
export function schedulerDueOf<R extends Due>(routines: readonly R[], runs: readonly Started[], now: number, checksFrom: number, skip: (routine: R) => boolean = () => false): number | null {
  let at = Infinity;
  for (const routine of routines) {
    if (!routine.enabled || skip(routine)) continue;
    const next = Math.min(routine.nextRunAt ?? Infinity, routine.checks ? routine.wakeAt ?? Infinity : Infinity);
    if (next !== Infinity) at = Math.min(at, routine.checks ? Math.max(next, checksFrom) : next);
  }
  for (const run of runs) {
    if (run.status === "queued") at = Math.min(at, run.retryAt ?? now);
    else at = Math.min(at, runLimitAt(run, now) ?? Infinity);
  }
  return at === Infinity ? null : at;
}
