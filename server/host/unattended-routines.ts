import { runsOnce } from "../../shared/limit-reset.ts";
import type { RoutineManager, RoutineManagerOptions, RoutineRun, RoutineRunOn, RoutineRunTrigger } from "../routines.ts";
import type { Store } from "../store.ts";
import { createUnattendedWork, type UnattendedWorkDeps } from "../unattended-work.ts";
import type { StarterRoutineWake } from "./starter-routine-wake.ts";

interface UnattendedRoutinesDeps {
  dir: string;
  policy: UnattendedWorkDeps["policy"];
  store: Store;
  routines: () => RoutineManager | null;
  shuttingDown: () => boolean;
  starterWake: () => StarterRoutineWake | undefined;
  syncRun: (run: RoutineRun) => void;
  startTurn: (botId: string, prompt: string, options: {
    threadId: string;
    runOn: RoutineRunOn;
    automationSource: RoutineRunTrigger;
    automationRunId: string;
    onDispatchError: (message: string) => void;
    onDispatched: () => void;
  }) => Promise<unknown>;
}

export function createUnattendedRoutines(deps: UnattendedRoutinesDeps) {
  const { dir, policy, store, routines } = deps;
  const work = createUnattendedWork({
    dir, policy, store,
    run: (routineId, _wakeKey, retry) => {
      try { return routines()?.runNow(routineId, undefined, retry) ?? null; }
      catch (error) {
        const queued = routines()?.runById(retry.runId);
        if (queued) return queued;
        throw error;
      }
    },
    retryRun: (id) => routines()?.runById(id),
    routineExists: (id) => {
      const manager = routines();
      return manager && !manager.schedulerState().unreadable ? manager.routineHeld(id) !== undefined : undefined;
    },
    closed: (threadId, messageId) => {
      const row = store.messagesFor(threadId).find((message) => message.id === messageId);
      if (!row?.automation?.needsYou) return;
      const { needsYou: _settled, ...automation } = row.automation;
      store.patchMessage(threadId, messageId, { automation });
    },
  });

  function retryRefusal(run: RoutineRun): string | undefined {
    const pending = work.retryPending(run.id);
    if (!pending && !run.unattendedRetry) return;
    const routine = routines()?.routineHeld(run.routineId);
    if (!policy().enabled || !pending || !routine?.enabled || runsOnce(routine.schedule)) {
      return "The unattended retry is no longer available. The routine's blocker was not resolved by this retry.";
    }
  }

  const routineHooks: Pick<RoutineManagerOptions, "startTurn" | "onRunDispatched" | "onRunChanged" | "unattendedRetryRefusal" | "hasUnattendedReservation"> = {
    unattendedRetryRefusal: retryRefusal,
    hasUnattendedReservation: work.retryPending,
    startTurn: async (botId, threadId, prompt, runOn, triggerSource, onDispatchError, runId, onDispatched) => {
      if (deps.shuttingDown()) {
        onDispatchError("The server is shutting down");
        return;
      }
      const run = routines()?.runById(runId);
      const refusal = run && retryRefusal(run);
      if (refusal) {
        onDispatchError(refusal);
        return;
      }
      deps.starterWake()?.running(botId, run?.routineName ?? "");
      await deps.startTurn(botId, prompt, { threadId, runOn, automationSource: triggerSource, automationRunId: runId, onDispatchError, onDispatched });
    },
    onRunDispatched: (runId) => work.runDispatched(runId),
    onRunChanged: (run) => {
      try { work.runChanged(run); }
      finally { deps.syncRun(run); }
    },
  };

  function restoreWakes() {
    const manager = routines();
    if (!manager || manager.schedulerState().unreadable) return;
    try { work.restoreWakes((id) => manager.runById(id)); }
    catch (error) { console.error("unattended work: could not restore retries", error); }
  }

  return { work, routineHooks, restoreWakes };
}
