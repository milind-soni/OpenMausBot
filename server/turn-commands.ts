// The app's own commands rewrite the text of the turn they start (/swarm and /burst, /setup, saving a run as a skill). A
// running turn read its text long ago, so a command sent meanwhile waits for a turn of its own instead of being steered
// into this one, where the engine would read it as ordinary words.
import { DESIGN_COMMAND, isTurnCommand } from "../shared/turn-command.ts";
import { expandBurstTurnText } from "./burst/command.ts";
import { expandSetupTurnText } from "./setup-mode.ts";
import { expandLearnTurnText } from "./skill-learn.ts";

export { isTurnCommand };

/** `/design`: the words also bring in the design canvas guide, whichever AI the bot runs on. */
export function expandDesignTurnText(text: string): string {
  const request = DESIGN_COMMAND.exec(text.trim())?.[1]?.trim();
  if (request === undefined) return text;
  return request ? `Design this on the design canvas: ${request}`
    : "Design something for me on the design canvas. Ask me in one short question what it is, then draw it.";
}

/** What the engine reads for a turn that starts with a command. `line`: the person's own words for this turn. A line that
 * waited in the queue comes with its reply quote or sender label in front, and may have a note after it (person-first), so
 * only the line itself is expanded where it is found. */
export function expandTurnCommand(prompt: string, line: string | undefined, saveRun: boolean): string {
  const expand = (text: string) => {
    const expanded = expandBurstTurnText(expandDesignTurnText(expandSetupTurnText(text)));
    return saveRun ? expandLearnTurnText(expanded) : expanded;
  };
  const typed = line?.trim() ?? "";
  if (!typed || !isTurnCommand(typed)) return expand(prompt);
  // At the start of a line first: a note's step label can hold the same words.
  const ownLine = `\n${prompt}`.lastIndexOf(`\n${typed}`);
  const at = ownLine < 0 ? prompt.lastIndexOf(typed) : ownLine;
  return at < 0 ? expand(prompt) : prompt.slice(0, at) + expand(typed) + prompt.slice(at + typed.length);
}
