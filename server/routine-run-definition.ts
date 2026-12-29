import { randomUUID } from "node:crypto";
import { runLane } from "./routine-lanes.ts";
import { cloneAttachments } from "./routine-attachments.ts";
import { routineComputer } from "./routine-computer.ts";
import type { Routine, RoutineInput, RoutineManagerOptions, RoutineRun } from "./routines.ts";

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
  if (destination?.previous) return destination.threadId;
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
  "routineName" | "prompt" | "durationMinutes" | "timeoutMinutes" | "attachments" | "target" | "groupId" | "botId" | "runOn" | "access" | "deliver" | "pushLine" | "sameConversation" | "computer" | "useLentComputer"> {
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
    pushLine: routine.pushLine,
    sameConversation: routine.sameConversation ? true : undefined,
    computer: routineComputer(routine.computer, routine),
    ...runLent(routine),
  };
}

export function applyResultsInput(options: RoutineManagerOptions, routine: Routine, value: RoutineInput["resultsThreadId"]) {
  if (routine.target !== "bot") {
    if (value != null) throw Object.assign(new Error("Results threads are only available for bot routines"), { status: 400 });
    delete routine.resultsThreadId;
    return;
  }
  if (value === undefined) return;
  if (value === null) {
    const destination = options.resolveResultsThread?.(routine, true);
    if (!destination || destination.main) {
      delete routine.resultsThreadId;
      return;
    }
    routine.resultsThreadId = destination.threadId;
    return () => options.discardResultsThread?.(routine.botId, destination.threadId);
  }
  if (typeof value !== "string" || !value.trim() || !options.isResultsThread?.(routine.botId, value.trim())) {
    throw Object.assign(new Error("Choose a visible results thread belonging to this bot"), { status: 400 });
  }
  routine.resultsThreadId = value.trim();
}

/** The opt-in a run carries, read when it is queued while the routine is on: unchecking it clears queued runs, and
 * turning the routine off cancels them, so the occurrence that uses up a schedule keeps the opt-in it was queued with. */
export function runLent(routine: Pick<Routine, "target" | "enabled" | "useLentComputer"> | undefined): Pick<RoutineRun, "useLentComputer"> {
  return { useLentComputer: routine?.target === "bot" && routine.enabled && routine.useLentComputer === true ? true : undefined };
}

/** The runs of a routine that have not started lose the opt-in the moment it is unchecked; the caller tells their cards. */
export function clearQueuedLent(runs: RoutineRun[], routineId: string): RoutineRun[] {
  const cleared = runs.filter((run) => run.routineId === routineId && run.status === "queued" && run.useLentComputer === true);
  for (const run of cleared) delete run.useLentComputer;
  return cleared;
}

export function allocateRun(routine: Routine, scheduledFor: number, manual: boolean, allocations: ResultsThreadAllocation[], sourceThreadId: string | undefined, botId: string, resolve: RoutineManagerOptions["resolveResultsThread"], now: number): RoutineRun {
    const own = botId === routine.botId, resultsThreadId = own ? resolveRoutineResultsThread(routine, resolve, allocations, now, sourceThreadId) : undefined; // another bot it runs for reports in its own chat, not the routine's results or source chat
    const run: RoutineRun = {
      id: randomUUID(),
      routineId: routine.id,
      ...routineRunDefinition(routine),
      botId, ...runLane(routine, botId), scheduledFor,
      status: "queued",
      manual,
      triggerSource: manual ? "manual" : "schedule",
      sourceThreadId: own ? sourceThreadId : undefined,
      resultsThreadId,
      createdAt: now,
    };
    return run;
}
