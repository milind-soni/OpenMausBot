import { envWhole } from "./env-limits.ts";
import { unresolvedResult } from "./routine-outcomes.ts";
import type { CheckHold } from "./routine-check-pacing.ts";
import type { RoutineAlert } from "./routine-recovery.ts";
import { cancelUnfinishedRuns } from "./routine-stops.ts";
import type { Routine, RoutineRun } from "./routines.ts";

export const FAILED_RUNS_BEFORE_PAUSE = 10;

/** OMB_ROUTINE_FAILURES_BEFORE_PAUSE: failed runs in a row that switch a routine off, a whole number; 0 never switches
 * it off for failing. Anything else leaves the default. */
export function failurePauseLimit(env: NodeJS.ProcessEnv = process.env): number {
  return envWhole(env.OMB_ROUTINE_FAILURES_BEFORE_PAUSE, FAILED_RUNS_BEFORE_PAUSE, 0);
}

/** A check found nothing new: no trouble and no run, and it was not held back from the AI with work it could not
 * start. A script that said `quiet` found nothing even while its runs were held for failing or for the day's cap. */
export function checkFoundNothing(result: { trouble?: string | null; run?: unknown; script?: { outcome?: string } | null }, hold: CheckHold | undefined): boolean {
  if (result.trouble || result.run || result.script?.outcome === "held") return false;
  return hold === undefined || (hold !== "running" && result.script?.outcome === "quiet");
}

export interface FailurePause extends ReturnType<typeof cancelUnfinishedRuns> { alert: RoutineAlert }

/** Counts `run`'s failure on the routine row, so a run-history eviction never loses it, and switches the routine off
 * when the count reaches the limit, with the count and the last error kept for the owner, stopping the runs still
 * queued or waiting for it. A run created before the routine last changed, or that never started work, counts for
 * nothing; an owner-account or lent-computer refusal ends the count, and so does a completed run or a check that found
 * nothing new since the last failure. A change or turning it on again clears it in `update`. */
export function pauseForFailures(routine: Routine, runs: readonly RoutineRun[], run: RoutineRun, now: number, limit = failurePauseLimit()): FailurePause | undefined {
  if (unresolvedResult(run.businessResult)) return undefined;
  if (limit === 0 || !routine.enabled || run.createdAt < routine.updatedAt) return undefined;
  if (run.ownerCause !== undefined || run.lendingRefused === true) { delete routine.failedInRow; return undefined; }
  if (run.startedAt == null) return undefined;
  const last = routine.failedInRow;
  const ended = !last || (routine.quietAt ?? -Infinity) > last.at
    || runs.some((other) => other.routineId === routine.id && other.status === "completed" && other.createdAt >= routine.updatedAt && (other.finishedAt ?? other.createdAt) > last.at);
  const count = ended ? 1 : last.runs + 1;
  if (count < limit) { routine.failedInRow = { runs: count, at: now }; return undefined; }
  const error = run.error ?? "";
  routine.enabled = false;
  routine.nextRunAt = null;
  delete routine.heldFor;
  delete routine.failedInRow;
  routine.pausedForFailures = { runs: count, at: now, error };
  routine.updatedAt = Math.max(now, routine.updatedAt + 1);
  const stopped = cancelUnfinishedRuns(runs, routine.id, now, "paused", `The routine was switched off after ${count} runs in a row failed`);
  return { ...stopped, alert: { detail: `${error} ${count} runs in a row failed, so it is switched off. Fix the cause, then turn it back on.`, switchedOff: true } };
}

/** Counts each run a restart ended as failed, as `failRun` does for a run that fails while the server is up. */
export function pauseRestartedFailures(routines: readonly Routine[], runs: readonly RoutineRun[], ended: readonly RoutineRun[], now: number) {
  const alerts = new Map<string, RoutineAlert>(), cancelled: RoutineRun[] = [], waited: RoutineRun[] = [];
  for (const { id, routineId, status } of ended) {
    const routine = routines.find((candidate) => candidate.id === routineId), run = runs.find((candidate) => candidate.id === id);
    const paused = status === "failed" && routine && run ? pauseForFailures(routine, runs, run, now) : undefined;
    if (!paused) continue;
    alerts.set(id, paused.alert); cancelled.push(...paused.cancelled); waited.push(...paused.waited);
  }
  return { alerts, cancelled, waited };
}

export type ClearedFailureStreaks = Map<string, { runId: string; failedInRow: NonNullable<Routine["failedInRow"]> }>;

/** Clears a routine's active failure streak when a current-revision run completes, so evicting that completed row from
 * run history can never resurrect the old streak. When `stash` is given, remembers the cleared streak by routine so
 * `rejectResult` can restore it if the consumer immediately rejects that completed run. */
export function clearFailureStreak(
  routines: readonly Routine[],
  run: Pick<RoutineRun, "id" | "routineId" | "createdAt">,
  stash?: ClearedFailureStreaks,
): void {
  const routine = routines.find((candidate) => candidate.id === run.routineId);
  if (!routine?.failedInRow || run.createdAt < routine.updatedAt) { stash?.delete(run.routineId); return; }
  const previous = routine.failedInRow;
  delete routine.failedInRow;
  if (stash) stash.set(run.routineId, { runId: run.id, failedInRow: previous });
}

/** Restores a streak cleared on `run`'s completion if `rejectResult` turns that run into a failure. */
export function restoreRejectedStreak(
  routines: readonly Routine[],
  run: Pick<RoutineRun, "id" | "routineId" | "createdAt">,
  stash: ClearedFailureStreaks,
): void {
  const saved = stash.get(run.routineId);
  stash.delete(run.routineId);
  if (!saved || saved.runId !== run.id) return;
  const routine = routines.find((candidate) => candidate.id === run.routineId);
  if (routine && !routine.failedInRow && run.createdAt >= routine.updatedAt) routine.failedInRow = saved.failedInRow;
}
