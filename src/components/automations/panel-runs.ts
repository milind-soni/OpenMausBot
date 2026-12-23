import { isRoutineProblemRun, type RoutineRun } from "@/lib/routines";

const RECENT = 5;

export function panelRuns(runs: readonly RoutineRun[], unseenRunIds: ReadonlySet<string>, pinnedRunId?: string): RoutineRun[] {
  return runs.filter((run, index) => index < RECENT || run.id === pinnedRunId || unseenRunIds.has(run.id) || (isRoutineProblemRun(run) && !run.seenAt));
}
