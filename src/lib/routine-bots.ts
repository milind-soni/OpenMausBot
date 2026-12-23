import type { Routine } from "@/lib/routines";

/** The most bots one routine runs for (MAX_ROUTINE_BOTS in server/routine-lanes.ts). */
export const ROUTINE_BOTS_MAX = 10;

/** Every bot a routine runs for, its own bot first. */
export function routineBotList(routine: Pick<Routine, "botId" | "botIds">): string[] {
  return [routine.botId, ...(routine.botIds ?? []).filter((botId) => botId !== routine.botId)];
}

/** Several bots suit only a bot routine on a schedule or at a set time, without checks, a brief or a script (serverError.routine.severalBots). */
export function routineTakesSeveralBots(target: Routine["target"], limitReset: boolean, existing?: Pick<Routine, "checks" | "deliver" | "script">): boolean {
  return target === "bot" && !limitReset && !existing?.checks && existing?.deliver == null && !existing?.script;
}

/** What a save sends as `botIds`: the list when it changed, an empty list to take a routine back to one bot, nothing when it stays.
 * Leaving an unchanged list out keeps a bot this person cannot see on the routine. */
export function routineBotsField(chosen: readonly string[], existing?: Pick<Routine, "botId" | "botIds">): { botIds?: string[] } {
  const before = existing ? routineBotList(existing) : [];
  if (existing && chosen.length === before.length && chosen.every((botId, index) => botId === before[index])) return {};
  if (chosen.length > 1) return { botIds: chosen.slice(0, ROUTINE_BOTS_MAX) };
  return existing?.botIds?.length ? { botIds: [] } : {};
}
