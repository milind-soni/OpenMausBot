// The app's own commands rewrite the text of the turn they start (/swarm and /burst, /setup, saving a run as a skill). A
// running turn read its text long ago, so a command sent meanwhile waits for a turn of its own instead of being steered
// into this one, where the engine would read it as ordinary words.
import { expandBurstTurnText, parseBurstCommand } from "./burst/command.ts";
import { expandSetupTurnText, parseSetupCommand } from "./setup-mode.ts";
import { expandLearnTurnText, parseSaveRunRequest } from "./skill-learn.ts";

export function isTurnCommand(text: string): boolean {
  return parseBurstCommand(text) !== null || parseSetupCommand(text) !== null || parseSaveRunRequest(text) !== null;
}

/** What the engine reads for a turn that starts with a command. `line`: the person's own words for this turn. A line that
 * waited in the queue comes with its reply quote or sender label in front, so the command is not at the start of `prompt`. */
export function expandTurnCommand(prompt: string, line: string | undefined, saveRun: boolean): string {
  const expand = (text: string) => {
    const expanded = expandBurstTurnText(expandSetupTurnText(text));
    return saveRun ? expandLearnTurnText(expanded) : expanded;
  };
  const leading = expand(prompt);
  if (leading !== prompt) return leading;
  const typed = line?.trim() ?? "";
  const at = typed && isTurnCommand(typed) ? prompt.lastIndexOf(typed) : -1;
  return at < 0 ? prompt : prompt.slice(0, at) + expand(typed) + prompt.slice(at + typed.length);
}
