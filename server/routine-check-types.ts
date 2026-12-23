import type { AutomationEvent } from "./routine-events.ts";
// What the scheduler hands code that runs before any AI run (RoutineManager's `checks`): the brief's checks
// (host/routine-checks.ts) and routine scripts (host/routine-scripts.ts).
import type { RoutineCheck, RoutineScriptJson, RoutineScriptRun } from "../shared/routines.ts";
import type { CheckHold } from "./routine-check-pacing.ts";
import type { SleepReads } from "./routine-due.ts";
import type { RoutineLineKey } from "./routine-lines.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** What a routine's checks found: items for one AI run, a sentence while an app cannot be read, the next time they
 * have something to do on time, and the sources they read this time. */
export interface RoutineCheckResult {
  run?: { prompt: string; key: string };
  trouble?: string;
  troubleCode?: string;
  wakeAt?: number;
  read?: RoutineCheck[];
  /** A script's run, kept with the result. */
  script?: RoutineScriptRun;
  /** The script ended the routine. */
  done?: true;
  /** A Run now's line when nothing went to the AI. */
  quiet?: { output: string; outputCode: RoutineLineKey };
}

export interface RoutineChecks {
  /** Runs a routine's checks. With `hold` they may do only what needs no AI, and their items wait. */
  check(routine: Routine, context: { manual: boolean; hold?: CheckHold; event?: AutomationEvent; argsOverride?: { value: RoutineScriptJson } }): Promise<RoutineCheckResult>;
  /** Items handed to a run that was never queued. */
  release(key: string): void;
  /** A run holding checked items ended. Called again on later changes to that run. */
  settled(run: RoutineRun): void;
  /** What these checks can find after a Cloud home's sleep (routine-due.ts); absent means "connected". */
  sleepReads?(routine: Routine): SleepReads;
}
