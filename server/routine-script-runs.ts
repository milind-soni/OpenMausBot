import { createHash } from "node:crypto";
import { runsOnce } from "../shared/limit-reset.ts";
import type { RoutineCheckResult } from "./routine-check-types.ts";
import type { Routine } from "./routines.ts";

/** What a script run was started for. */
export interface ScriptRan { identity: string; enabled: boolean }

type ScriptDefinition = Pick<Routine, "script" | "prompt" | "botId" | "enabled"> & Partial<Routine>;

export const scriptIdentity = (routine: ScriptDefinition): string => createHash("sha256").update(JSON.stringify([
  routine.script?.sha256, routine.script?.args ?? null, routine.prompt, routine.botId,
  routine.target, routine.botIds, routine.accounts, routine.access, routine.computer,
  routine.runOn, routine.useLentComputer, routine.deliver,
])).digest("hex");

export const scriptRanFor = (routine: ScriptDefinition): ScriptRan | undefined =>
  routine.script ? { identity: scriptIdentity(routine), enabled: routine.enabled } : undefined;

export function scriptResultKept(ran: ScriptRan, current: ScriptDefinition | undefined, manual: boolean): boolean {
  if (!current?.script || scriptIdentity(current) !== ran.identity) return false;
  return manual || current.enabled || !ran.enabled;
}

/** The routine has no tick after this one: it runs once, or this was an interval's last occurrence (which switched it off). */
export const lastTick = (routine: Pick<Routine, "schedule" | "enabled" | "nextRunAt">): boolean =>
  runsOnce(routine.schedule) || (!routine.enabled && routine.nextRunAt === null);

/** The run row a scheduled script leaves where nothing else would show it, or null: a one-time script that failed or
 * was held has no next tick (a failed run); a repeating one leaves one row when a failure streak starts (missed, so it is
 * in the run history and To review without holding back its later sends), and none for the failures after it. */
export function scriptLostRun(routine: Pick<Routine, "script" | "schedule">, result: RoutineCheckResult, scheduled: boolean): { line: string; status: "failed" | "missed" } | null {
  if (!scheduled || !routine.script || result.run) return null;
  if (!runsOnce(routine.schedule)) return result.trouble && result.script?.failures === 1 ? { line: result.trouble, status: "missed" } : null;
  if (result.trouble) return { line: result.trouble, status: "failed" };
  return result.script?.outcome === "held" && result.quiet ? { line: result.quiet.output, status: "failed" } : null;
}
