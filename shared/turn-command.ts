import { SAVE_RUN_AS_SKILL_LINE } from "./learn-request.ts";

export const SWARM_COMMAND = /^\/(?:swarm|burst)(?:\s+|$)([\s\S]*)$/i;
export const SETUP_COMMAND = /^\/setup(?:\s+|$)([\s\S]*)$/i;
export const DESIGN_COMMAND = /^\/design(?:\s+|$)([\s\S]*)$/i;

/** One of the app's own commands that rewrite the text of the turn they start. A running turn cannot take one, so it
 * waits in the queue for a turn of its own. */
export function isTurnCommand(text: string): boolean {
  const line = text.trim();
  return SWARM_COMMAND.test(line) || SETUP_COMMAND.test(line) || DESIGN_COMMAND.test(line) || line.startsWith(SAVE_RUN_AS_SKILL_LINE);
}
