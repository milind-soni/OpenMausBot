// One-time routines that come due while none of their bots may start: a person paused them all, or a usage cap is
// reached. That does not use the run up. It is due again once the bots are resumed, or the cap resets or is raised.
import { runsOnce } from "../shared/limit-reset.ts";
import { lanesPaused, routineBots } from "./routine-lanes.ts";
import type { Routine, RoutineManagerOptions, RoutineRun } from "./routines.ts";

type May = Pick<RoutineManagerOptions, "held" | "capSkip">;

export const waitsForResume = (routine: Routine, { held }: May): boolean =>
  routine.target === "bot" && runsOnce(routine.schedule) && lanesPaused(routine, held);

/** Its time is the one a reached cap moved it to, and nobody has changed the routine since. */
function movedByCap(routine: Routine, runs: readonly RoutineRun[]): boolean {
  const last = runs.findLast((run) => run.routineId === routine.id);
  return last?.status === "missed" && last.skipped?.behind.startsWith("cap:") === true && routine.updatedAt <= last.finishedAt!;
}

/** The ones whose wait is over: passed over while paused (`passedAt`: when the scheduler last looked), or moved by a cap
 * that lets one of their bots start again. */
export function postponedRoutines(routines: readonly Routine[], runs: readonly RoutineRun[], passedAt: number, may: May): Routine[] {
  return routines.filter((routine) => routine.enabled && routine.nextRunAt !== null && runsOnce(routine.schedule) && !waitsForResume(routine, may)
    && (routine.nextRunAt <= passedAt || (movedByCap(routine, runs) && routineBots(routine).some((botId) => !may.capSkip?.(botId, routine.id)))));
}

export function dueFrom(routine: Routine, now: number): void {
  if (routine.schedule.type === "once") routine.schedule = { type: "once", at: now };
  routine.nextRunAt = now;
}
