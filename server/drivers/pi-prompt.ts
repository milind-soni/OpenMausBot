// What a pi turn's prompt message carries. OpenMausBot's standing prompt (the stable half) is in pi's system prompt
// (pi-launch.ts, --append-system-prompt), so the message carries only the per-conversation half: the volatile note when
// it is new or changed, a changed team roster, and the person's words. Nothing per-conversation precedes the standing
// prompt, so a provider's prompt cache holds it across a bot's turns and conversations.
import type { SendTurnInput } from "../contracts.ts";
import { promptHalves, readPromptSplitReceipt, splitSessionNote, withContextNote, withRosterNote, type PromptSplitReceipt } from "./prompt-split.ts";

/** Sends the volatile half again after this many turns without it, for history rewrites no event reports. */
export const PI_PROMPT_RE_ANCHOR_TURNS = 24;

export interface PiTurnMessage {
  message: string;
  /** The receipt to record once pi accepts the prompt. */
  pending: { key: string; receipt: PromptSplitReceipt } | null;
  /** The message is one of pi's own slash commands, sent as the person typed it: pi runs one only when the message
   * starts with it. The notes wait for the next turn, so the process's roster stays as it was. */
  slashCommand?: true;
}

/** The person's words: `userText` when the harness passed it separately from injected prefixes (recall, unread thread
 * posts, turn clock), otherwise the turn's text without the recall block the harness put in front of it. */
export function piUserWords(turn: Pick<SendTurnInput, "text" | "recalled" | "userText">): string {
  if (turn.userText !== undefined) return turn.userText;
  return turn.recalled && turn.text.startsWith(`${turn.recalled}\n\n`) ? turn.text.slice(turn.recalled.length + 2) : turn.text;
}

/** Whether a slash command can go to pi as typed: only when the standing prompt is in pi's own system prompt, which
 * happens for a split prompt; an unsplit one travels in the message, so its turn keeps it. */
export function piSendsCommandsAsTyped(turn: SendTurnInput): boolean {
  return promptHalves(turn).stable !== null;
}

/** `sessionFile`: the session the prompt lands in, when known; `roster`: the roster the process has now; `command`:
 * the pi slash command the person's words start with, if any. The recall block waits for the next turn as the notes do. */
export function piTurnMessage(turn: SendTurnInput, sessionFile: string | null, roster: string, command: string | null = null): PiTurnMessage {
  if (command && piSendsCommandsAsTyped(turn)) return { message: piUserWords(turn), pending: null, slashCommand: true };
  const halves = promptHalves(turn);
  if (halves.stable === null) return { message: turn.system ? `${turn.system}\n\n${turn.text}` : turn.text, pending: null };
  const key = sessionFile ? JSON.stringify([turn.threadId, sessionFile]) : null;
  const { note, receipt } = splitSessionNote(halves.stable, halves.volatile, key ? readPromptSplitReceipt("pi", key) : null,
    Boolean(turn.mentionTurn), PI_PROMPT_RE_ANCHOR_TURNS);
  const message = withRosterNote(withContextNote(note, turn.text), turn.systemRoster ?? "", roster);
  return { message, pending: key ? { key, receipt } : null };
}
