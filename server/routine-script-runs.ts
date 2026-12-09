// When a routine's script result is kept, read against what the routine was when the script started (RoutineManager's
// runChecks). A script has side effects, so its result is never thrown away for bookkeeping alone (the schedule moving
// on, its last occurrence switching it off) and the script never runs twice for one tick; only a change to what it ran
// (its code, its instructions, its bot) or the person switching it off while it ran drops the result.
import { runsOnce } from "../shared/limit-reset.ts";
import type { RoutineCheckResult } from "./routine-check-types.ts";
import type { Routine } from "./routines.ts";

/** What a script run was started for. */
export interface ScriptRan { sha256: string; prompt: string; botId: string; enabled: boolean }

export const scriptRanFor = (routine: Pick<Routine, "script" | "prompt" | "botId" | "enabled">): ScriptRan | undefined =>
  routine.script ? { sha256: routine.script.sha256, prompt: routine.prompt, botId: routine.botId, enabled: routine.enabled } : undefined;

/** The routine still runs what the script ran: a Run now's result stands while its run is queued, a scheduled one
 * unless the routine was switched off while the script ran (one already off for its last occurrence still counts). */
export function scriptResultKept(ran: ScriptRan, current: Pick<Routine, "script" | "prompt" | "botId" | "enabled"> | undefined, manual: boolean): boolean {
  if (!current?.script || current.script.sha256 !== ran.sha256 || current.prompt !== ran.prompt || current.botId !== ran.botId) return false;
  return manual || current.enabled || !ran.enabled;
}

/** A one-time script that failed or was held has no next tick to try again: the line its failed run shows, or null. */
export function onceScriptLost(routine: Pick<Routine, "script" | "schedule">, result: RoutineCheckResult, scheduled: boolean): string | null {
  if (!scheduled || !routine.script || !runsOnce(routine.schedule) || result.run) return null;
  if (result.trouble) return result.trouble;
  return result.script?.outcome === "held" ? result.quiet?.output ?? null : null;
}
