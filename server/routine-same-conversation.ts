// Automations that keep one conversation (sameConversation: webhooks, app events and schedules): each run continues the
// conversation its trigger's run before worked in. Runs of such a trigger take turns in it (sameRoutineWorking in routines.ts).
import { startFresh } from "./fresh-start.ts";
import type { RoutineRun } from "./routines.ts";
import type { Store } from "./store.ts";

/** The conversation the same trigger's latest earlier run for this bot worked in; null for its first run. `runs` newest first (listRuns). */
export function previousEventThread(runs: readonly RoutineRun[], run: Pick<RoutineRun, "id" | "routineId" | "botId">): string | null {
  if (!run.routineId) return null;
  return runs.find((other) => other.id !== run.id && other.routineId === run.routineId && other.botId === run.botId && other.threadId)?.threadId ?? null;
}

/** The conversation a run that keeps one conversation joins. Gone (deleted) or never there: null, so this run starts a
 *  new conversation and the next run continues that one. */
export function continuedConversation(runs: readonly RoutineRun[], run: RoutineRun, exists: (threadId: string) => boolean): string | null {
  const previous = run.target === "bot" ? previousEventThread(runs, run) : null;
  return previous && exists(previous) ? previous : null;
}

/** A scheduled routine keeps one conversation for the person to read, not for the engine: a run that joins it starts a new
 * session behind a fresh-start divider; the last run's report rides along only when the routine has continuity on.
 * Otherwise run N reads every run before it, its stale tool results included, until a summary drops the bot's rules.
 * A webhook or app event keeps its history: one conversation is opted into there, and its events can be one exchange. */
export function startsFreshEachRun(run: Pick<RoutineRun, "sameConversation" | "target" | "triggerSource">): boolean {
  return run.sameConversation === true && run.target === "bot" && run.triggerSource !== "webhook";
}

export function syncRoutineExecution(
  store: Pick<Store, "taskByThread" | "patchTask" | "messagesFor" | "activePath" | "appendMessage">,
  run: RoutineRun,
  sourceThreadId: string | undefined,
  threadBusy: (botId: string, threadId: string) => boolean,
): void {
  const { botId, threadId } = run;
  if (run.target !== "bot" || !threadId || threadId === sourceThreadId) return;
  const task = store.taskByThread(botId, threadId);
  if (!task) return;
  if (task.routineRunId === run.id) {
    if (sourceThreadId && task.unread) store.patchTask(botId, threadId, { unread: false });
    return;
  }
  if (run.status !== "running") return;
  const hasMessages = store.messagesFor(threadId).length > 0;
  if (!run.sameConversation && (task.routineRunId || hasMessages)) return;
  if (startsFreshEachRun(run) && hasMessages && !threadBusy(botId, threadId)) {
    startFresh(store, botId, threadId, "harness");
  }
  store.patchTask(botId, threadId, { routineRunId: run.id, unread: false });
}
