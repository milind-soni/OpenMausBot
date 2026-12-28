// A routine whose author may no longer use its bot (a team's bot taken from them): it is switched off, its runs end, the
// one going on now included, and it stays off until someone turns it on.
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

const UNFINISHED: ReadonlySet<RoutineRun["status"]> = new Set(["queued", "running", "waiting"]);

export const BARRED_WHILE_RUNNING = "The routine was paused while this run was going";

/** The routines to switch off: on, held, or running although off. */
export function barredRoutines(routines: readonly Routine[], runs: readonly RoutineRun[], barred: (routineId: string) => boolean): Routine[] {
  const unfinished = new Set(runs.flatMap((run) => (UNFINISHED.has(run.status) ? [run.routineId] : [])));
  return routines.filter((routine) => (routine.enabled || routine.heldFor || unfinished.has(routine.id)) && barred(routine.id));
}

/** Changes the routines and runs it is given, for the caller to save and announce. `running`: the runs left for it to stop. */
export function switchOff(routines: readonly Routine[], runs: readonly RoutineRun[], now: number): ReturnType<typeof cancelUnfinishedRuns> & { running: RoutineRun[] } {
  const stopped = routines.map((routine) => {
    Object.assign(routine, { enabled: false, nextRunAt: null, updatedAt: Math.max(now, routine.updatedAt + 1) });
    delete routine.heldFor;
    return cancelUnfinishedRuns(runs, routine.id, now, "paused");
  });
  const off = new Set(routines.map((routine) => routine.id));
  return { cancelled: stopped.flatMap((one) => one.cancelled), waited: stopped.flatMap((one) => one.waited), running: runs.filter((run) => run.status === "running" && off.has(run.routineId)) };
}
