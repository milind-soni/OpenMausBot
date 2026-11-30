import { cloneAttachments } from "./routine-attachments.ts";
import type { Routine, RoutineManagerOptions, RoutineRun } from "./routines.ts";

export type ResultsThreadAllocation = { botId: string; threadId: string };

export function resolveRoutineResultsThread(
  routine: Routine,
  resolve: RoutineManagerOptions["resolveResultsThread"],
  allocations: ResultsThreadAllocation[],
  now: number,
  sourceThreadId = routine.sourceThreadId,
): string | undefined {
  if (routine.target !== "bot" || !resolve) return routine.resultsThreadId;
  const destination = resolve({ ...routine, sourceThreadId }, false);
  const own = destination?.main ? undefined : destination?.threadId;
  if (own !== routine.resultsThreadId) {
    if (own) allocations.push({ botId: routine.botId, threadId: own });
    if (own) routine.resultsThreadId = own;
    else delete routine.resultsThreadId;
    routine.updatedAt = Math.max(now, routine.updatedAt + 1);
  }
  return destination?.threadId;
}

export function routineRunDefinition(routine: Routine): Pick<RoutineRun,
  "routineName" | "prompt" | "durationMinutes" | "timeoutMinutes" | "attachments" | "target" | "groupId" | "botId" | "runOn" | "access" | "deliver" | "sameConversation" | "useLentComputer"> {
  return {
    routineName: routine.name,
    prompt: routine.prompt,
    durationMinutes: routine.durationMinutes,
    ...(routine.timeoutMinutes === undefined ? {} : { timeoutMinutes: routine.timeoutMinutes }),
    attachments: cloneAttachments(routine.attachments),
    target: routine.target,
    groupId: routine.groupId,
    botId: routine.botId,
    runOn: routine.runOn ?? "maus",
    access: routine.access,
    deliver: routine.deliver,
    sameConversation: routine.sameConversation ? true : undefined,
    ...runLent(routine),
  };
}

/** The opt-in a run carries, read from its routine when the run starts: a queued run the person unchecked, or one whose
 * routine they turned off, starts without it. */
export function runLent(routine: Pick<Routine, "target" | "enabled" | "useLentComputer"> | undefined): Pick<RoutineRun, "useLentComputer"> {
  return { useLentComputer: routine?.target === "bot" && routine.enabled && routine.useLentComputer === true ? true : undefined };
}

/** The runs of a routine that have not started lose the opt-in the moment it is unchecked or the routine is turned off. */
export function clearQueuedLent(runs: RoutineRun[], routineId: string): void {
  for (const run of runs) if (run.routineId === routineId && run.status === "queued") delete run.useLentComputer;
}
