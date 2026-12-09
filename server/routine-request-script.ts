// A routine's script in a bot's trigger request: checked when the request is made, shown in full on its card with the
// tools it uses, and approved by the person before it runs, unless the conversation is at Full access. The card holds
// the code it shows, and confirming it applies that code (its fingerprint covers it), so what runs is what was approved.
import type { RoutineScript } from "../shared/routines.ts";
import type { RoutineRequestOperation, RoutineRequestSchedule } from "../shared/routine-request.ts";
import { CHECK_RUNS_PER_DAY } from "./routine-check-pacing.ts";
import { intervalHasRestrictions } from "./routine-intervals.ts";
import { cleanScript } from "./routine-input.ts";
import type { RoutineManager } from "./routines.ts";
import { routineOf } from "./routine-list.ts";
import { serverLine } from "./server-lines.ts";

/** A script as a request carries it, checked: the same refusal the routine itself would give. */
export function requestScript(input: { code: string; args?: unknown }): RoutineScript {
  return cleanScript(input);
}

/** The change adds a script, or new code to one: the person approves it on its card unless the conversation is at Full
 * access. Removing a script, or changing only its args, asks for nothing more. */
export function scriptNeedsApproval(operation: RoutineRequestOperation, manager: RoutineManager): boolean {
  if (operation.action === "create") return Boolean(operation.routine.script);
  if (operation.action !== "update" || !operation.changes.script) return false;
  return routineOf(manager, operation.routineId)?.script?.sha256 !== operation.changes.script.sha256;
}

const USE = { shell: "server.routines.card.scriptShell", browser: "server.routines.card.scriptBrowser", fetch: "server.routines.card.scriptFetch" } as const;

/** Each tool a script uses, in the person's words. */
export function scriptUses(uses: readonly string[], language?: string): string {
  const words = uses.map((use) => use === "app:*" ? serverLine(language, "server.routines.card.scriptAnyApp")
    : use.startsWith("app:") ? serverLine(language, "server.routines.card.scriptApp", { app: use.slice(4) })
    : use in USE ? serverLine(language, USE[use as keyof typeof USE]) : use);
  return words.length ? words.join(", ") : serverLine(language, "server.routines.card.scriptNoTools");
}

/** How often a script routine runs, in place of the AI run count: its script runs on each tick, the AI only when the
 * script wakes it, within the daily cap (routine-check-pacing.ts). */
export function scriptCadenceLine(schedule: RoutineRequestSchedule, language?: string): string {
  const perDay = schedule.type === "interval" && !intervalHasRestrictions(schedule) ? Math.round(1440 / schedule.everyMinutes) : null;
  const cadence = schedule.type === "once" ? serverLine(language, "server.routines.card.scriptCadenceOnce")
    : perDay ? serverLine(language, "server.routines.card.scriptCadenceTimes", { count: perDay })
    : serverLine(language, "server.routines.card.scriptCadenceSchedule");
  return serverLine(language, "server.routines.card.scriptCadence", { cadence, cap: CHECK_RUNS_PER_DAY });
}

/** The card's section for a change's script: removed, or what it uses and its whole code; nothing without one. */
export function scriptCardSection(operation: RoutineRequestOperation, definition: { script?: RoutineScript }, language?: string): string[] {
  if (operation.action === "update" && operation.changes.script === null) return ["", ...scriptCardLines(null, language)];
  return definition.script ? ["", ...scriptCardLines(definition.script, language)] : [];
}

/** The card's lines for a script: what it uses, and its whole code. */
export function scriptCardLines(script: RoutineScript | null | undefined, language?: string): string[] {
  if (script === null) return [serverLine(language, "server.routines.card.scriptRemoved")];
  if (!script) return [];
  return [
    serverLine(language, "server.routines.card.script", { uses: scriptUses(script.uses, language), sha: script.sha256.slice(0, 12) }),
    ...(script.args === undefined ? [] : [serverLine(language, "server.routines.card.scriptArgs", { args: JSON.stringify(script.args) })]),
    serverLine(language, "server.routines.card.scriptCode"), script.code,
  ];
}
