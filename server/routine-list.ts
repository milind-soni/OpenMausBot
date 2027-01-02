// The routines as the app is sent them: a copy of each with how its runs have gone lately. The whole list is asked for
// often, and a server holds up to two thousand runs, so the list reads the runs once and gives each routine its own; a
// caller that wants one routine or one run asks for that one (`routineOf`, `heldRoutineOf`, `runOf`) and never for the
// list to pick from.
import { cloneAttachments } from "./routine-attachments.ts";
import { routineHostWarning } from "./routine-execution.ts";
import { noStartSpacing } from "./routine-no-start.ts";
import { outcomesNewestFirst } from "./routine-outcomes.ts";
import { weekRuns } from "./routine-recovery.ts";
import { cloneSchedule } from "./routine-schedules.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** A run as it is held, its own args and SDK tenant included: what a failed save rolls back to. */
export function heldRun(run: RoutineRun): RoutineRun {
  return {
    ...run,
    attachments: cloneAttachments(run.attachments),
    denials: run.denials ? [...run.denials] : undefined,
    backupRefusals: run.backupRefusals ? run.backupRefusals.map((refusal) => ({ ...refusal, selection: { ...refusal.selection }, ...(refusal.models ? { models: [...refusal.models] } : {}) })) : undefined,
  };
}

export function cloneRun(run: RoutineRun): RoutineRun {
  const { scriptArgsProvided: _provided, scriptArgs: _args, scriptArgsStarted: _started, scriptArgsDefinition: _definition, waitTenant: _tenant, pauseAfterFiringHandled: _handled, backupRefusals: _refusals, resultTurnId: _resultTurn, ...shown } = heldRun(run);
  return shown;
}

export function cloneRoutine(routine: Routine): Routine {
  return {
    ...routine,
    schedule: cloneSchedule(routine.schedule),
    attachments: cloneAttachments(routine.attachments),
  };
}

/** Copies of the runs that pass the test, newest first: what `listRuns()` gives. */
export function runsNewestFirst(runs: readonly RoutineRun[], wanted: (held: Readonly<RoutineRun>) => boolean): RoutineRun[] {
  return runs.filter(wanted).sort((a, b) => b.scheduledFor - a.scheduledFor).map(cloneRun);
}

/** Each routine's runs, in the order they are held: one pass over the runs, whatever the number of routines. A run whose
 * routine is gone keeps its group, which nothing asks for. */
export function runsByRoutine<T extends { routineId: string }>(runs: readonly T[]): Map<string, T[]> {
  const own = new Map<string, T[]>();
  for (const run of runs) {
    const group = own.get(run.routineId);
    if (group) group.push(run); else own.set(run.routineId, [run]);
  }
  return own;
}

/** A copy of the routine without its package stamp, with its failures in a row, its spacing, its week and its warning.
 * `runs` is every run held or only this routine's own in the order they are held: each reading below leaves out another
 * routine's runs itself, so both give the same answer. */
export function routineWithHealth(routine: Routine, runs: readonly RoutineRun[], now: () => number, warningForReset?: (engine: string) => string | undefined): Routine {
  const outcomes = outcomesNewestFirst(runs, routine.id);
  const success = outcomes.findIndex(run => run.status === "completed");
  const failures = success < 0 ? outcomes.length : success;
  const { installedPackage: _installedPackage, ...visible } = cloneRoutine(routine);
  if (visible.schedule.type === "limit_reset") {
    const warning = warningForReset?.(visible.schedule.engine);
    if (warning) {
      visible.resetWarning = warning;
      visible.nextRunAt = null;
      visible.schedule.at = null;
    }
  }
  const warning = visible.resetWarning ?? routineHostWarning(routine), week = weekRuns(runs, routine.id, now()), spaced = noStartSpacing(routine, runs);
  return { ...visible, ...(failures ? { failureStreak: failures } : {}), ...(spaced ? { noStartStreak: spaced.streak } : {}), ...(week ? { weekRuns: week } : {}), ...(warning ? { warning } : {}) };
}

/** What `listRoutines()` gives: the runs are read once, and each routine's health comes from its own. */
export function routinesWithHealth(routines: readonly Routine[], runs: readonly RoutineRun[], now: () => number, warningForReset?: (engine: string) => string | undefined): Routine[] {
  const own = runsByRoutine(runs);
  return routines.map((routine) => routineWithHealth(routine, own.get(routine.id) ?? [], now, warningForReset));
}

/** The run `listRuns()` lists first under this id, without listing them: the one scheduled latest, and of two scheduled
 * for the same moment the one held first. */
export function runHeldById<T extends { id: string; scheduledFor: number }>(runs: readonly T[], id: string): T | undefined {
  let found: T | undefined;
  for (const run of runs) if (run.id === id && (!found || run.scheduledFor > found.scheduledFor)) found = run;
  return found;
}

type Listed = { listRoutines(): Routine[] };
type Manager<Extra> = (Listed & Partial<Extra>) | null | undefined;

/** The routine `listRoutines()` has under this id, exactly as it gives it (a copy, with its health), without the rest of
 * the list worked out. A manager without the one-routine look-up (a test's stand-in) is asked for its list as before. */
export function routineOf(manager: Manager<{ routineById(id: string): Routine | undefined }>, id: string): Routine | undefined {
  if (!manager) return undefined;
  return manager.routineById ? manager.routineById(id) : manager.listRoutines().find((routine) => routine.id === id);
}

/** The first routine the test passes, as `listRoutines().find(test)` gives it. The test is put to the routine as it is
 * held, so it may only read what the routine itself says (never its health or its package stamp) and change nothing. */
export function routineWhereOf(manager: Manager<{ routineWhere(test: (held: Readonly<Routine>) => boolean): Routine | undefined }>, test: (held: Readonly<Routine>) => boolean): Routine | undefined {
  if (!manager) return undefined;
  return manager.routineWhere ? manager.routineWhere(test) : manager.listRoutines().find(test);
}

/** The routine under this id as it is held now, for a caller that reads what the routine itself says on the spot: no
 * health, no copy, the package stamp still on it, and no `attachments` at all where the copy has an empty list. Never
 * changed, kept, sent anywhere or handed to code that might. */
export function heldRoutineOf(manager: Manager<{ routineHeld(id: string): Readonly<Routine> | undefined }>, id: string): Readonly<Routine> | undefined {
  if (!manager) return undefined;
  return manager.routineHeld ? manager.routineHeld(id) : manager.listRoutines().find((routine) => routine.id === id);
}

/** The run `listRuns()` has under this id, a copy as it gives, without every run copied and sorted to find it. */
export function runOf(manager: ({ listRuns(): RoutineRun[]; runById?(id: string): RoutineRun | undefined }) | null | undefined, id: string): RoutineRun | undefined {
  if (!manager) return undefined;
  return manager.runById ? manager.runById(id) : manager.listRuns().find((run) => run.id === id);
}
