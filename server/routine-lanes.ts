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

/** The bot whose lane `run` is on, or undefined when the routine has one lane (every run of it is on that lane). */
export function laneBot(routine: Lanes | undefined, botId: string): string | undefined {
  return routine && routineBots(routine).length > 1 ? botId : undefined;
}

/** Whether `run` is one of the routine's runs on the lane `bot` names (every run of the routine when undefined). */
export const onLane = (run: Pick<RoutineRun, "routineId" | "botId">, routineId: string, bot: string | undefined): boolean =>
  run.routineId === routineId && (bot === undefined || run.botId === bot);

/** The id its scheduled occurrences are recorded under in the occurrence ledger: the routine's own id for its own bot,
 * so a routine for one bot keeps the records it always had, and a short id from each other bot's id. */
export function occurrenceRoutineId(routine: Lanes | undefined, routineId: string, botId: string): string {
  return routine && botId !== routine.botId && laneBot(routine, botId) ? `${routineId}:${createHash("sha256").update(botId).digest("hex").slice(0, 16)}` : routineId;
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

/** The run as the occurrence ledger records it: under its own bot's id when its routine runs for several bots. */
export function occurrenceRow(run: RoutineRun, routine: Lanes | undefined): RoutineRun {
  const routineId = occurrenceRoutineId(routine, run.routineId, run.botId);
  return routineId === run.routineId ? run : { ...run, routineId };
}

/** Every run as the occurrence ledger records it. */
export function occurrenceRows(routines: readonly Routine[], runs: readonly RoutineRun[]): RoutineRun[] {
  const byId = new Map(routines.map((routine) => [routine.id, routine]));
  return runs.map((run) => occurrenceRow(run, byId.get(run.routineId)));
}

/** The bots an update keeps: a new bot named alone takes its old bot's place, unless it is one of them already. */
export function updatedRoutineBots(routine: Lanes, patch: { botId?: string; botIds?: string[] | null }): string[] | null | undefined {
  if (Object.hasOwn(patch, "botIds")) return patch.botIds;
  const next = patch.botId?.trim();
  return next && routine.botIds?.includes(next) ? routine.botIds
    : routine.botIds?.map((botId) => (botId === routine.botId ? next || botId : botId));
}
