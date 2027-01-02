// When routines next need this machine: the desktop's keep-awake (`wakeHold`) and a Cloud home's sleep check
// (server/cloud-power.ts). Pure over RoutineManager's routines and runs.
import type { Routine, RoutineRun } from "./routines.ts";
import { runLimitAt } from "./routine-bounds.ts";
import { codeFirst } from "./routine-check-pacing.ts";

export function schedulableRuns(routines: readonly Routine[], runs: readonly RoutineRun[], warning: (schedule: Routine["schedule"]) => string | undefined) {
  const blocked = new Set(routines.filter(routine => warning(routine.schedule)).map(routine => routine.id));
  return blocked.size ? runs.filter(run => run.status !== "queued" || (run.triggerSource ?? (run.manual ? "manual" : "schedule")) === "manual" || !blocked.has(run.routineId)) : runs;
}

type Due = Pick<Routine, "enabled" | "nextRunAt" | "checks" | "wakeAt" | "checkedAt"> & Partial<Pick<Routine, "id" | "createdAt" | "script" | "scriptRun">>;
type Run = Pick<RoutineRun, "status" | "retryAt">;
type Ended = Run & Partial<Pick<RoutineRun, "routineId" | "finishedAt">>;
const startsLater = (run: Run, now: number) => run.status === "queued" && (run.retryAt ?? 0) > now;
/** Every time a run is due: enabled routines' next runs and queued runs' retries. A routine with checks counts only the
 * next time they have something to do on time (`checksDue`). */
const dueTimes = <R extends Due>(routines: readonly R[], runs: readonly Run[], now: number, checksDue: (routine: R) => number | undefined) =>
  [...routines.filter((routine) => routine.enabled).map((routine) => routine.checks ? checksDue(routine) : routine.scriptRun?.resume?.at ?? routine.nextRunAt),
    ...runs.filter((run) => startsLater(run, now)).map((run) => run.retryAt)].filter((at): at is number => typeof at === "number");

/** The longest a sleeping Cloud home leaves its routines' checks unread while they read a connected app. */
export const CHECK_WAKE_MS = 60 * 60_000;
/** The longest it leaves them unread when no app they may read was connected at the last look: a connection made where this
 * home cannot see it (another device, the connected-apps service's own page) is found by the next check. */
export const UNSEEN_CHECK_WAKE_MS = 6 * 60 * 60_000;
/** What a routine's checks can find after a sleep. "connected": an app they read is connected. "unconnected": apps they may
 * read, none connected at the last look. "local": only this home's own runs. "nothing": never anything here. */
export type SleepReads = "connected" | "unconnected" | "local" | "nothing";
/** On the desktop, plain checks run whenever the computer is awake and never keep it awake. */
const meetingsDue = (routine: Due) => routine.wakeAt;
const ENDED = new Set(["completed", "failed", "missed"]);
/** Runs end only while the home is awake, so a "runs" check has something to read after a sleep only when another routine's
 * run ended since its last check. */
const runsToRead = (routine: Due, runs: readonly Ended[]) => Boolean(routine.checks?.includes("runs")) && runs.some((run) =>
  run.routineId !== routine.id && ENDED.has(run.status) && (run.finishedAt ?? 0) > (routine.checkedAt ?? routine.createdAt ?? 0));
const checkEvery = (reads: SleepReads, runsWaiting: boolean): number | null => {
  if (reads === "nothing") return null;
  if (reads === "connected" || runsWaiting) return CHECK_WAKE_MS;
  return reads === "unconnected" ? UNSEEN_CHECK_WAKE_MS : null;
};
/** A Cloud home also wakes a while after the last check (`checkEvery`), never before the routine's next check. A check that
 * ran without a checked time (trouble, or a run it queued) counts from now, so it can never hold the home awake. */
const cloudChecksDue = <R extends Due>(now: number, runs: readonly Ended[], sleepReads: (routine: R) => SleepReads) => (routine: R) => {
  if (routine.nextRunAt == null || !routine.checks?.length) return routine.wakeAt;
  const reads = sleepReads(routine);
  const every = checkEvery(reads, reads !== "nothing" && runsToRead(routine, runs));
  if (every === null) return routine.wakeAt;
  const after = (routine.checkedAt ?? now) + every;
  const retried = after <= now && routine.nextRunAt > now;
  return Math.min(routine.wakeAt ?? Infinity, Math.max(retried ? now + every : after, routine.nextRunAt));
};

type WakeHold = { hold: boolean; reason?: "running" | "due"; at?: number };
/** Hold the desktop awake for a run due within the horizon. A started run is its bot's turn (server/bots-working.ts). */
export function dueHoldOf(routines: readonly Due[], runs: readonly Run[], now: number, horizonMs: number): WakeHold {
  const due = dueTimes(routines, runs, now, meetingsDue).filter((at) => at <= now + horizonMs).sort((a, b) => a - b)[0];
  return due === undefined ? { hold: false } : { hold: true, reason: "due", at: due };
}

/** A run queued to start now, started or waiting on a person, or one due within the horizon. */
export function wakeHoldOf(routines: readonly Due[], runs: readonly Run[], now: number, horizonMs: number): WakeHold {
  if (runs.some((run) => ["queued", "running", "waiting"].includes(run.status) && !startsLater(run, now))) return { hold: true, reason: "running" };
  return dueHoldOf(routines, runs, now, horizonMs);
}

/** A Cloud home's sleep check: a run queued to start now, or running, keeps it awake. One waiting for a person does
 * not: their answer wakes the home. */
export const activeRunsOf = (runs: readonly Run[], now: number) => runs.some((run) => run.status === "running" || (run.status === "queued" && !startsLater(run, now)));

/** The earliest time a run is due; null when none. */
export function nextDueOf<R extends Due>(routines: readonly R[], runs: readonly Ended[], now: number, sleepReads: (routine: R) => SleepReads = () => "connected"): number | null {
  const due = dueTimes(routines, runs, now, cloudChecksDue(now, runs, sleepReads));
  return due.length ? Math.min(...due) : null;
}

type Started = Run & Pick<RoutineRun, "startedAt" | "timeoutMinutes" | "waitedMs" | "workedMs" | "asked" | "attention" | "waitingSince" | "target">;
/** When this process's scheduler next has work: a routine's next run, or its checks once `checksFrom` has passed; a queued
 * run (now, or its retry); a started run reaching its limit (routine-bounds.ts). `skip` leaves out routines whose target is gone. */
export function schedulerDueOf<R extends Due>(routines: readonly R[], runs: readonly Started[], now: number, checksFrom: number, skip: (routine: R) => boolean = () => false): number | null {
  let at = Infinity;
  for (const routine of routines) {
    if (!routine.enabled || skip(routine)) continue;
    at = Math.min(at, routine.scriptRun?.resume?.at ?? Infinity);
    const next = Math.min(routine.nextRunAt ?? Infinity, routine.checks ? routine.wakeAt ?? Infinity : Infinity);
    if (next !== Infinity) at = Math.min(at, codeFirst(routine) ? Math.max(next, checksFrom) : next);
  }
  for (const run of runs) {
    if (run.status === "queued") at = Math.min(at, run.retryAt ?? now);
    else at = Math.min(at, runLimitAt(run, now) ?? Infinity);
  }
  return at === Infinity ? null : at;
}
