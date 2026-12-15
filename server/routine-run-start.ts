import { redactSecretsInText } from "./redact.ts";
import { composeExecutionPrompt, continuityCarry } from "./routine-execution.ts";
import { startPrompt } from "./routine-recovery.ts";
import type { Routine, RoutineManagerOptions, RoutineRun, RoutineRunTrigger } from "./routines.ts";
import type { UnattendedRetry } from "./unattended-work.ts";

export function manualRoutineRuns(
  createRun: (sourceThreadId?: string, botId?: string) => RoutineRun,
  sourceThreadId: string | undefined,
  bots: string[],
  retry: UnattendedRetry | undefined,
): [RoutineRun, ...RoutineRun[]] {
  const run = createRun(sourceThreadId, retry?.botId);
  if (retry) {
    run.id = retry.runId;
    if (retry.answer) {
      const question = JSON.stringify(redactSecretsInText(retry.answer.question, run.botId));
      const answer = JSON.stringify(redactSecretsInText(retry.answer.text, run.botId));
      run.unattendedAnswer = `The person answered a blocker for this routine. Use their answer for that question within the routine's existing instructions and permissions.\nQuestion: ${question}\nAnswer: ${answer}`;
    }
    return [run];
  }
  return [run, ...bots.slice(1).map((botId) => createRun(undefined, botId))];
}

export function startRoutineBotTurn(
  options: RoutineManagerOptions,
  run: RoutineRun,
  threadId: string,
  prompt: string,
  triggerSource: RoutineRunTrigger,
  routines: readonly Routine[],
  runs: readonly RoutineRun[],
  onDispatchError: (message: string) => void,
): Promise<void> {
  const first = composeExecutionPrompt({ id: run.routineId, name: run.routineName, trigger: triggerSource, runOn: run.runOn ?? "maus" }, prompt, run.attachments, continuityCarry(run, routines, runs));
  return options.startTurn(
    run.botId,
    threadId,
    startPrompt(run, prompt, run.unattendedAnswer ? `${first}\n\n${run.unattendedAnswer}` : first, (first) => options.promptSaid?.(threadId, first) === true),
    run.runOn ?? "maus",
    triggerSource,
    onDispatchError, run.id, () => notifyRunDispatched(options, run.id),
  );
}

export function notifyRunDispatched(options: RoutineManagerOptions, runId: string) {
  try {
    options.onRunDispatched?.(runId);
  } catch (error) {
    console.error("routine: dispatch confirmation failed", error);
  }
}
