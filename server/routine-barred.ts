// A routine whose author may no longer use its bot (a team's bot taken from them): it is switched off, its runs end, the
// one going on now included, and it stays off until someone turns it on. A webhook follows the same rule for whoever made
// it (webhooks.ts `endBarred`), and its runs end here too.
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

const UNFINISHED: ReadonlySet<RoutineRun["status"]> = new Set(["queued", "running", "waiting"]);

export const BARRED_WHILE_RUNNING = "The routine was paused while this run was going";

/** The routines to switch off: on, held, or running although off. */
export function barredRoutines(routines: readonly Routine[], runs: readonly RoutineRun[], barred: (routineId: string) => boolean): Routine[] {
  const unfinished = new Set(runs.flatMap((run) => (UNFINISHED.has(run.status) ? [run.routineId] : [])));
  return routines.filter((routine) => (routine.enabled || routine.heldFor || unfinished.has(routine.id)) && barred(routine.id));
}

export type EndedRuns = ReturnType<typeof cancelUnfinishedRuns> & { running: RoutineRun[] };

/** Changes the runs of these routines or webhooks, for the caller to save and announce. `running`: those left for it to stop. */
export function endRuns(ids: readonly string[], runs: readonly RoutineRun[], now: number, message?: string): EndedRuns {
  const stopped = ids.map((id) => cancelUnfinishedRuns(runs, id, now, "paused", message));
  const ended = new Set(ids);
  return { cancelled: stopped.flatMap((one) => one.cancelled), waited: stopped.flatMap((one) => one.waited), running: runs.filter((run) => run.status === "running" && ended.has(run.routineId)) };
}

/** As `endRuns`, with the routines themselves off. */
export function switchOff(routines: readonly Routine[], runs: readonly RoutineRun[], now: number): EndedRuns {
  for (const routine of routines) {
    Object.assign(routine, { enabled: false, nextRunAt: null, updatedAt: Math.max(now, routine.updatedAt + 1) });
    delete routine.heldFor;
  }
  return endRuns(routines.map((routine) => routine.id), runs, now);
}
