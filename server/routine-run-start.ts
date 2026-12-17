import { runsOnce } from "../shared/limit-reset.ts";
import { redactSecretsInText } from "./redact.ts";
import { matchesRoutineTask } from "./routine-run-definition.ts";
import { composeExecutionPrompt, continuityCarry } from "./routine-execution.ts";
import { startPrompt } from "./routine-recovery.ts";
import type { Routine, RoutineManagerOptions, RoutineRun, RoutineRunTrigger } from "./routines.ts";
import type { UnattendedRetry } from "./unattended-work.ts";

export const RETRY_UNDELIVERED = "The blocker retry was not delivered because the routine’s checks did not start a turn. The blocker is still open.";
export const RETRY_UNAVAILABLE = "The unattended retry is no longer available. The routine's blocker was not resolved by this retry.";

export function isUnattendedRetry(run: RoutineRun, options: RoutineManagerOptions): boolean {
  return Boolean(run.unattendedRetry || run.unattendedAnswer || options.hasUnattendedReservation?.(run.id));
}

/** Why a queued unattended retry can no longer run: its routine changed, or the blocker refuses it. */
export function unattendedRetryRefusal(run: RoutineRun, routine: Routine | undefined, options: RoutineManagerOptions): string | undefined {
  if (!isUnattendedRetry(run, options)) return;
  return !routine?.enabled || runsOnce(routine.schedule) || !matchesRoutineTask(routine, run.botId, run.taskKey) ? RETRY_UNAVAILABLE : options.unattendedRetryRefusal?.(run);
}

export function manualRoutineRuns(
  createRun: (sourceThreadId?: string, botId?: string) => RoutineRun,
  sourceThreadId: string | undefined,
  bots: string[],
  retry: UnattendedRetry | undefined,
): [RoutineRun, ...RoutineRun[]] {
  const run = createRun(sourceThreadId, retry?.botId);
  if (retry) {
    run.id = retry.runId;
    run.unattendedRetry = "pending";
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
  onDispatched: () => void,
): Promise<void> {
  const first = composeExecutionPrompt({ id: run.routineId, name: run.routineName, trigger: triggerSource, runOn: run.runOn ?? "maus" }, prompt, run.attachments, continuityCarry(run, routines, runs));
  return options.startTurn(
    run.botId,
    threadId,
    startPrompt(run, prompt, run.unattendedAnswer ? `${first}\n\n${run.unattendedAnswer}` : first, (first) => !isUnattendedRetry(run, options) && options.promptSaid?.(threadId, first) === true),
    run.runOn ?? "maus",
    triggerSource,
    onDispatchError, run.id, onDispatched,
  );
}

export function notifyRunDispatched(options: RoutineManagerOptions, run: RoutineRun | undefined, save: () => void) {
  if (!run || !["running", "waiting"].includes(run.status)) return;
  try {
    if (isUnattendedRetry(run, options)) {
      run.unattendedRetry = "dispatched";
      save();
    }
    options.onRunDispatched?.(run.id);
  } catch (error) {
    console.error("routine: dispatch confirmation failed", error);
  }
}
