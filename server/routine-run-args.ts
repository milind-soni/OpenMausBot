// The args one Run now gives its routine's script in place of the ones saved with it (POST /api/routines/:id/run): JSON
// the caller sends for that run alone. They reach the program's `args` binding and nothing else: the code it was approved
// with, its hash, the tools it lists, the bot it runs as and the worker's limits stay as the routine holds them.
//
// Security invariant: a run's own args are used once. They are saved before its script starts, and the run fails rather
// than runs again when the server restarts or the routine changed in between.
import type { RoutineScriptJson } from "../shared/routines.ts";
import { jsonWithin, SCRIPT_ARGS_BYTES } from "./routine-script.ts";
import { scriptsRefused } from "./routine-script-place.ts";
import { scriptIdentity } from "./routine-script-runs.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** What a run carries while it runs with args of its own; cloneRun leaves all of it out of what the app is sent. */
export interface ScriptArgsFields {
  /** The caller gave this run args of its own: `scriptArgs` is what it gave, `null` included, where a body that named
   * none leaves both out. */
  scriptArgsProvided?: true;
  scriptArgs?: RoutineScriptJson;
  /** Its script was started with them, so it may have had side effects. */
  scriptArgsStarted?: boolean;
  /** `scriptIdentity` of the routine they were taken for. */
  scriptArgsDefinition?: string;
}

const ACTIVE = new Set(["queued", "running", "waiting"]);
const BODY = "Run now takes a JSON object with an optional args field.";
const NO_SCRIPT = "Only a routine with a script can be run with args of its own.";
const BUSY = "This routine is already running. Wait for it to finish, then run it with args of its own.";
const CHANGED = "The routine changed before this run started, so its own args were not used.";
const SPENT_STARTED = "A run with its own args was interrupted; its side effects may have happened. Inspect before running it again.";
const SPENT_UNSTARTED = "A run with its own args was interrupted before its script started.";
const PARKED = "This routine's script is parked until its next event, so a run with args of its own cannot start. Send the event first.";

export function clearScriptArgs(run: ScriptArgsFields): void {
  delete run.scriptArgsProvided; delete run.scriptArgs; delete run.scriptArgsStarted; delete run.scriptArgsDefinition;
}

/** The runs that took args of their own, kept here rather than on the row: the args are cleared once such a run's
 * script has run, and its routine's scheduled tick must keep waiting for it until the run settles. */
const argsRuns = new Set<string>();

export function holdArgsRun(runId: string): void { argsRuns.add(runId); }

/** The routines that still have a run of their own args unfinished, so their scheduled tick waits for it. Read once
 * per scheduler pass; a hold whose run is gone or has settled is dropped as it goes. */
export function heldArgsRoutines(runs: readonly RoutineRun[]): Set<string> {
  const held = new Set<string>();
  for (const id of argsRuns) {
    const run = runs.find((candidate) => candidate.id === id);
    if (!run || !ACTIVE.has(run.status)) { argsRuns.delete(id); continue; }
    held.add(run.routineId);
  }
  return held;
}

/** The args a Run now's body asks for; `provided` is false for a body that names none. */
export function runArgsOf(body: unknown): { ok: true; provided: boolean; value?: RoutineScriptJson } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: BODY };
  const other = Object.keys(body).find((key) => key !== "args");
  if (other !== undefined) return { ok: false, error: `${BODY} It had ${other}.` };
  const args = (body as { args?: unknown }).args;
  if (!Object.hasOwn(body, "args") || args === undefined) return { ok: true, provided: false };
  const within = jsonWithin(args, SCRIPT_ARGS_BYTES, "Run args");
  return within.ok ? { ok: true, provided: true, value: within.value } : { ok: false, error: within.error };
}

/** Throws when this routine cannot start a run with args of its own now. */
export function assertArgsRun(routine: Routine, runs: readonly RoutineRun[], checking: ReadonlySet<string>): void {
  const refused = scriptsRefused();
  if (refused) throw Object.assign(new Error(refused), { status: 400 });
  if (!routine.script) throw Object.assign(new Error(NO_SCRIPT), { status: 400 });
  if (checking.has(routine.id) || runs.some((run) => run.routineId === routine.id && ACTIVE.has(run.status))) throw Object.assign(new Error(BUSY), { status: 409 });
  // A parked script resumes at its event alone: this run brings none, so its args would be cleared without ever reaching the script.
  if (routine.scriptRun?.resume) throw Object.assign(new Error(PARKED), { status: 409 });
}

/** Marks the run's own args as spent before its script starts; a save that fails leaves the mark off. */
export function startScriptArgs(run: RoutineRun, save: () => void): void {
  run.scriptArgsStarted = true;
  try { save(); } catch (error) { delete run.scriptArgsStarted; throw error; }
}

/** Why these args may no longer be used, or null; they are cleared when they may not. */
export function spentScriptArgs(run: RoutineRun, routine: Routine): string | null {
  const why = run.scriptArgsStarted ? SPENT_STARTED : run.scriptArgsDefinition !== scriptIdentity(routine) ? CHANGED : null;
  if (why) clearScriptArgs(run);
  return why;
}

/** A saved run's own args, as far as they can be trusted. */
export function loadScriptArgs(run: RoutineRun): ScriptArgsFields {
  if (run.scriptArgsProvided !== true) return {};
  const args = jsonWithin(run.scriptArgs, SCRIPT_ARGS_BYTES, "Run args");
  return { scriptArgsProvided: true, ...(args.ok ? { scriptArgs: args.value } : {}), ...(run.scriptArgsStarted === true ? { scriptArgsStarted: true } : {}),
    ...(typeof run.scriptArgsDefinition === "string" && /^[a-f0-9]{64}$/.test(run.scriptArgsDefinition) ? { scriptArgsDefinition: run.scriptArgsDefinition } : {}) };
}

/** Why a saved run's own args are not used again. */
export const spentScriptArgsLine = (started: boolean): string => (started ? SPENT_STARTED : SPENT_UNSTARTED);
