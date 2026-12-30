import type { RoutineRunReport } from "../shared/routines.ts";
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

export interface AlertOnceOutcome {
  routine: Routine;
  cancelled: RoutineRun[];
  waited: RoutineRun[];
}

/** Runs that existed before a manual re-enable must not pause the routine when their report arrives late. */
export function markRunsHandled(runs: RoutineRun[], routineId: string): void {
  for (const run of runs) if (run.routineId === routineId) run.pauseAfterFiringHandled = true;
}

/** Marks a posted report handled for its run and pauses the routine when its first successful scheduled alert fires with the option on. */
export function noteAlertOnce(
  routine: Routine | undefined,
  run: RoutineRun,
  report: RoutineRunReport | undefined,
  runs: RoutineRun[],
  now: number,
): AlertOnceOutcome | null {
  if (!report) return null;
  if (run.manual || (run.triggerSource ?? "schedule") !== "schedule") return null;
  if (run.pauseAfterFiringHandled) return null;
  run.pauseAfterFiringHandled = true;
  const delivered = report.state === "posted" ? report.notice === undefined : report.state === "quiet" && report.postedElsewhere === true;
  if (!delivered || !routine || !routine.enabled || routine.pauseAfterFiring !== true || run.status !== "completed") return null;
  Object.assign(routine, { enabled: false, nextRunAt: null, pausedAfterFiringAt: now, updatedAt: Math.max(now, routine.updatedAt + 1) });
  delete routine.heldFor;
  for (const candidate of runs) if (candidate.routineId === routine.id) candidate.pauseAfterFiringHandled = true;
  return { routine, ...cancelUnfinishedRuns(runs, routine.id, now, "paused") };
}
