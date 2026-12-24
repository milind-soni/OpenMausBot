// A routine's script in a bot's trigger request: checked when the request is made, shown in full on its card with the
// tools it uses, and approved by the person before it runs, unless the conversation is at Full access. The card holds
// the code it shows, and confirming it applies that code (its fingerprint covers it), so what runs is what was approved.
import { createHash } from "node:crypto";

import type { RoutineScript } from "../shared/routines.ts";
import type { RoutineRequestOperation, RoutineRequestSchedule } from "../shared/routine-request.ts";
import { CHECK_RUNS_PER_DAY } from "./routine-check-pacing.ts";
import { intervalHasRestrictions } from "./routine-intervals.ts";
import { cleanScript } from "./routine-input.ts";
import type { RoutineManager } from "./routines.ts";
import { routineOf } from "./routine-list.ts";
import { serverLine } from "./server-lines.ts";

/** What a bot can't send back: the marks trigger_info puts where it hid a secret (redact.ts). */
const HIDDEN = /«redacted \d+ chars»|••••••/u;
const HIDDEN_REFUSAL = "This script still holds the marks where trigger_info hid a secret, so it would no longer work. Send script_args alone to change its args (its code stays as saved), or ask the person to change the code in Automations.";

/** A script as a request carries it, checked: the same refusal the routine itself would give. A change that brings
 * args without code keeps the saved code (`kept`), which the bot only ever reads with its secrets hidden. */
export function requestScript(input: { code?: string; args?: unknown }, kept?: RoutineScript, eventOnly = false): RoutineScript {
  const code = input.code ?? kept?.code;
  if (code === undefined) return cleanScript({ code: "" });
  // The code only: args are the bot's own values, and one may hold those characters.
  if (input.code !== undefined && HIDDEN.test(input.code)) throw Object.assign(new Error(HIDDEN_REFUSAL), { status: 400 });
  return cleanScript({ code, ...(input.args === undefined ? {} : { args: input.args }) }, eventOnly);
}

/** What the person approves of a script: its code and its args, since args can name the command, the address or the
 * tool it runs. */
export function scriptApproval(script: Pick<RoutineScript, "sha256" | "args">): string {
  return createHash("sha256").update(script.sha256).update("\n").update(canonicalJson(script.args ?? null)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

const UNCHANGED = "Nothing changed: this routine's script already has this code and these args.";

/** A change's script, left out when it is the one already saved (the same code and args), so resending it changes
 * nothing and leaves the person's pending cards for this routine as they are. A change with nothing else is refused. */
export function withoutSavedScript<T extends { script?: RoutineScript | null }>(changes: T, saved: RoutineScript | undefined): T {
  if (!changes.script || !saved || scriptApproval(changes.script) !== scriptApproval(saved)) return changes;
  const { script: _same, ...rest } = changes;
  if (!Object.values(rest).some((value) => value !== undefined)) throw Object.assign(new Error(UNCHANGED), { status: 400 });
  return rest as T;
}

/** The change adds a script, or new code or args to one: the person approves it on its card unless the conversation is
 * at Full access. Removing a script asks for nothing more. */
export function scriptNeedsApproval(operation: RoutineRequestOperation, manager: RoutineManager): boolean {
  if (operation.action === "create") return Boolean(operation.routine.script);
  if (operation.action !== "update" || !operation.changes.script) return false;
  const saved = routineOf(manager, operation.routineId)?.script;
  return !saved || scriptApproval(saved) !== scriptApproval(operation.changes.script);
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
  if (schedule.type === "event") return serverLine(language, "server.routines.card.eventAction");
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
