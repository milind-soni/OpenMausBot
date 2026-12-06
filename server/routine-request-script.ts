// A routine's script in a bot's trigger request: checked when the request is made, shown in full on its card with the
// tools it uses, and approved by the person before it runs, unless the conversation is at Full access. The card holds
// the code it shows, and confirming it applies that code (its fingerprint covers it), so what runs is what was approved.
import type { RoutineScript } from "../shared/routines.ts";
import type { RoutineRequestOperation } from "../shared/routine-request.ts";
import { cleanScript } from "./routine-input.ts";
import type { RoutineManager } from "./routines.ts";
import { routineOf } from "./routine-list.ts";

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

const USE: Record<string, string> = { shell: "commands in the bot's box", browser: "the bot's browser", fetch: "web addresses (fetch)" };

/** Each tool a script uses, in the person's words. */
export function scriptUses(uses: readonly string[]): string {
  const words = uses.map((use) => use === "app:*" ? "any connected app" : use.startsWith("app:") ? `connected app ${use.slice(4)}` : USE[use] ?? use);
  return words.length ? words.join(", ") : "no tools";
}

/** The card's lines for a script: what it uses, and its whole code. */
export function scriptCardLines(script: RoutineScript | null | undefined): string[] {
  if (script === null) return ["Script: removed; each run starts the AI"];
  if (!script) return [];
  return [
    `Script: runs on each tick with no AI and wakes the bot only when it returns send. Uses: ${scriptUses(script.uses)}. Code sha256 ${script.sha256.slice(0, 12)}`,
    ...(script.args === undefined ? [] : [`Script args: ${JSON.stringify(script.args)}`]),
    "Script code:", script.code,
  ];
}
