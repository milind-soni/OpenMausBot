// The bots one routine runs for. A routine names its own bot in `botId`; `botIds`, when it runs for more than one,
// lists them all with that bot first. Each bot is a lane: one run per bot per occurrence, and a run waits or is skipped
// only behind a run on its own lane. A routine for one bot has one lane, whichever bot its older runs had.
import { createHash } from "node:crypto";

import type { Routine, RoutineRun } from "./routines.ts";

/** At most this many bots run one routine. */
export const MAX_ROUTINE_BOTS = 10;

type Lanes = Pick<Routine, "botId" | "botIds">;

/** The bots it runs for, its own bot first. */
export function routineBots(routine: Lanes): string[] {
  return [routine.botId, ...(routine.botIds ?? []).filter((botId) => botId !== routine.botId)];
}

/** The bot list a routine keeps: none when it runs for its own bot alone. Unknown shapes and repeats are dropped. */
export function cleanRoutineBots(botId: string, botIds: unknown): string[] | undefined {
  if (!Array.isArray(botIds)) return undefined;
  const bots = [...new Set([botId, ...botIds.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean)])];
  return bots.length > 1 ? bots.slice(0, MAX_ROUTINE_BOTS) : undefined;
}

/** Whether `run` is on `bot`'s lane of `routine`: that bot's runs, and while the routine has one lane, its older runs from
 * before it had lanes too. A run made on another bot's lane stays on that lane after the bot is taken off the routine. */
export const onLane = (run: Pick<RoutineRun, "routineId" | "botId" | "laneId">, routine: Lanes & { id: string }, bot: string): boolean =>
  run.routineId === routine.id && (run.botId === bot || (run.laneId === undefined && routineBots(routine).length === 1));

/** Whether another run on `run`'s lane still works there, or a stop there is not confirmed yet. Only runs that take turns
 * (a schedule's, and those that keep one conversation) wait for the lane's work; every run waits for a stop. */
export function laneBusy(run: RoutineRun, routine: (Lanes & { id: string }) | undefined, runs: readonly RoutineRun[],
  turnLive: ((run: RoutineRun) => boolean | null) | undefined, stopping: (threadId: string | undefined) => boolean): boolean {
  const mine = (other: RoutineRun) => routine ? onLane(other, routine, run.botId) : other.routineId === run.routineId;
  const takesTurns = (run.triggerSource ?? (run.manual ? "manual" : "schedule")) === "schedule" || run.sameConversation === true;
  return runs.some((other) => mine(other) && (stopping(other.threadId)
    || (takesTurns && other.id !== run.id && (["running", "waiting"].includes(other.status) || turnLive?.(other) === true))));
}

/** The id its scheduled occurrences are recorded under in the occurrence ledger: the routine's own id for its own bot,
 * so a routine for one bot keeps the records it always had, and a short id from each other bot's id. */
export function occurrenceRoutineId(routine: Lanes | undefined, routineId: string, botId: string): string {
  return routine && botId !== routine.botId && routineBots(routine).length > 1 ? `${routineId}:${createHash("sha256").update(botId).digest("hex").slice(0, 16)}` : routineId;
}

/** Takes a deleted bot out of every routine that runs for it besides its own bot, and returns the routines it changed. */
export function dropRoutineBot(routines: Routine[], botId: string): Routine[] {
  const changed = routines.filter((routine) => routine.botId !== botId && routine.botIds?.includes(botId));
  for (const routine of changed) {
    const botIds = cleanRoutineBots(routine.botId, routine.botIds!.filter((id) => id !== botId));
    if (botIds) routine.botIds = botIds; else delete routine.botIds;
  }
  return changed;
}

/** The bots of `routine` whose own lane has no queued, running or waiting run. */
export const freeLaneBots = (routine: Lanes & { id: string }, runs: readonly RoutineRun[]): string[] =>
  routineBots(routine).filter((botId) => !runs.some((run) => onLane(run, routine, botId) && ["queued", "running", "waiting"].includes(run.status)));

/** Whether every bot `routine` runs for is paused, so it takes no runs now. */
export const lanesPaused = (routine: Lanes, paused?: (botId: string) => unknown): boolean => routineBots(routine).every((botId) => Boolean(paused?.(botId)));

/** `routine` as `plan` spaces it from one lane's runs, per bot it runs for (each lane by its own runs, as a tick starts them),
 * keeping the plan whose next run comes first among bots not `paused`; one lane plans from all its runs as before. */
export function earliestLanePlan<R extends Lanes & { id: string; nextRunAt: number | null }>(routine: R, runs: readonly RoutineRun[], plan: (runs: readonly RoutineRun[], botId: string) => R, paused?: (botId: string) => unknown): R {
  const bots = routineBots(routine), open = bots.filter((botId) => !paused?.(botId));
  if (bots.length < 2) return plan(runs, routine.botId);
  return (open.length ? open : bots).map((botId) => plan(runs.filter((run) => onLane(run, routine, botId)), botId)).reduce((first, next) => (next.nextRunAt ?? Infinity) < (first.nextRunAt ?? Infinity) ? next : first);
}

/** The lane a new run on `botId` is made on: its occurrence id, when the routine runs for several bots. */
export function runLane(routine: Lanes & { id: string }, botId: string): { laneId?: string } {
  return routineBots(routine).length > 1 ? { laneId: occurrenceRoutineId(routine, routine.id, botId) } : {};
}

/** The run as the occurrence ledger records it: under the lane it was made on, whatever bots its routine runs for now. */
export function occurrenceRow(run: RoutineRun): RoutineRun {
  return run.laneId === undefined || run.laneId === run.routineId ? run : { ...run, routineId: run.laneId };
}

/** The bots an update keeps: a new bot named alone takes its old bot's place, unless it is one of them already. */
export function updatedRoutineBots(routine: Lanes, patch: { botId?: string; botIds?: string[] | null }): string[] | null | undefined {
  if (Object.hasOwn(patch, "botIds")) return patch.botIds;
  const next = patch.botId?.trim();
  return next && routine.botIds?.includes(next) ? routine.botIds
    : routine.botIds?.map((botId) => (botId === routine.botId ? next || botId : botId));
}
