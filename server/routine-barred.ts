// A routine whose author may no longer use its bot (a team's bot taken from them): it is switched off, its runs that
// have not started and those waiting for the person end, and it stays off until someone turns it on.
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** The routines to switch off: on, held, or about to run although off. */
export function barredRoutines(routines: readonly Routine[], runs: readonly RoutineRun[], barred: (routineId: string) => boolean): Routine[] {
  const queued = new Set(runs.flatMap((run) => (run.status === "queued" ? [run.routineId] : [])));
  return routines.filter((routine) => (routine.enabled || routine.heldFor || queued.has(routine.id)) && barred(routine.id));
}

/** Changes the routines and runs it is given, for the caller to save and announce. */
export function switchOff(routines: readonly Routine[], runs: readonly RoutineRun[], now: number): ReturnType<typeof cancelUnfinishedRuns> {
  const stopped = routines.map((routine) => {
    Object.assign(routine, { enabled: false, nextRunAt: null, updatedAt: Math.max(now, routine.updatedAt + 1) });
    delete routine.heldFor;
    return cancelUnfinishedRuns(runs, routine.id, now, "paused");
  });
  return { cancelled: stopped.flatMap((one) => one.cancelled), waited: stopped.flatMap((one) => one.waited) };
}
