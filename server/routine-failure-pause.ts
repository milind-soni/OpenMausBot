import { envWhole } from "./env-limits.ts";
import { failedRuns } from "./routine-failure-spacing.ts";
import type { RoutineAlert } from "./routine-recovery.ts";
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

export const FAILED_RUNS_BEFORE_PAUSE = 10;

/** OMB_ROUTINE_FAILURES_BEFORE_PAUSE: failed runs in a row that switch a routine off, a whole number; 0 never switches
 * it off for failing. Anything else leaves the default. */
export function failurePauseLimit(env: NodeJS.ProcessEnv = process.env): number {
  return envWhole(env.OMB_ROUTINE_FAILURES_BEFORE_PAUSE, FAILED_RUNS_BEFORE_PAUSE, 0);
}

export interface FailurePause extends ReturnType<typeof cancelUnfinishedRuns> { alert: RoutineAlert }

/** Switches the routine off when `run` is the failure that makes the streak reach the limit, with the count and the
 * last error kept for the owner, and stops the runs still queued or waiting for it. The streak is the one spacing
 * counts, so a completed run, a change, turning it on again or an owner-account failure starts it again, and so does a
 * check that found nothing new (`quietAt`; a check held back from the AI, which found work it could not start, does not). */
export function pauseForFailures(routine: Routine, runs: readonly RoutineRun[], run: RoutineRun, now: number, limit = failurePauseLimit()): FailurePause | undefined {
  if (limit === 0 || !routine.enabled) return undefined;
  const failed = failedRuns(routine, runs).filter((failure) => routine.quietAt === undefined || failure.createdAt >= routine.quietAt);
  if (failed.length < limit || failed[0]?.id !== run.id) return undefined;
  const error = run.error ?? "";
  routine.enabled = false;
  routine.nextRunAt = null;
  delete routine.heldFor;
  routine.pausedForFailures = { runs: failed.length, at: now, error };
  routine.updatedAt = Math.max(now, routine.updatedAt + 1);
  const stopped = cancelUnfinishedRuns(runs, routine.id, now, "paused", `The routine was switched off after ${failed.length} runs in a row failed`);
  return { ...stopped, alert: { detail: `${error} ${failed.length} runs in a row failed, so it is switched off. Fix the cause, then turn it back on.`, switchedOff: true } };
}
