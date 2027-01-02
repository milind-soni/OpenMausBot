import type { RoutineRun } from "../../shared/routines";

export type {
  RoutineIntervalWindow,
  RoutineSchedule,
  RoutineScheduleInput,
  RoutineRunOn,
  RoutineComputer,
  RoutineTarget,
  RoutineGoalStatus,
  RoutineContextAttachment,
  RoutineRunTrigger,
  RoutineRunStatus,
  Routine,
  RoutineRun,
  RoutineInput,
  RoutineScript,
  RoutineScriptRun,
} from "../../shared/routines";
export { canPauseAfterFiring, ROUTINE_GOAL_RUN_LIMIT_MINUTES, ROUTINE_HANDOFF_WAIT, ROUTINE_PUSH_LINE_MAX, ROUTINE_RUN_LIMIT_MAX_MINUTES, ROUTINE_RUN_LIMIT_MINUTES, isCountedSkip, isRoutineProblemRun, type RoutineRunLimits, type RoutineRunStatusFilter } from "../../shared/routines";

export function runsByRoutine(runs: readonly RoutineRun[]): Map<string, RoutineRun[]> {
  const groups = new Map<string, RoutineRun[]>();
  for (const run of runs) {
    const { routineId } = run;
    const group = groups.get(routineId);
    if (group) group.push(run);
    else groups.set(routineId, [run]);
  }
  return groups;
}
