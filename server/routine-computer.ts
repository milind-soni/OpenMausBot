// The computer a bot routine keeps from the chat it was made in, and the pin each of its runs starts with.
import { ROUTINE_COMPUTERS, type RoutineComputer } from "../shared/routines.ts";
import { chosenPin } from "./surface.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** A routine's own computer as it may hold one: only a bot routine that runs on this server keeps one. */
export function routineComputer(value: unknown, routine: Pick<Routine, "target" | "runOn">): RoutineComputer | undefined {
  if (routine.target !== "bot" || routine.runOn === "cloud") return undefined;
  return ROUTINE_COMPUTERS.find((computer) => computer === value);
}

/** The computer the person chose for a chat; a place a turn picked on its own (Auto) is not kept. */
export function chatComputer(task: { surface?: RoutineComputer; surfaceSource?: "user" | "auto" } | undefined): RoutineComputer | undefined {
  return chosenPin(task) ?? undefined;
}

/** The pin a run's own new conversation starts with, so its turns work where the routine's chat did. */
export function runComputerPin(run: Pick<RoutineRun, "computer" | "runOn" | "target">): { surface: RoutineComputer; surfaceSource: "user" } | undefined {
  const computer = routineComputer(run.computer, run);
  return computer ? { surface: computer, surfaceSource: "user" } : undefined;
}
