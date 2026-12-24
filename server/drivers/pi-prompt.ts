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
}

/** `sessionFile`: the session the prompt lands in, when known; `roster`: the roster the process has now. */
export function piTurnMessage(turn: SendTurnInput, sessionFile: string | null, roster: string): PiTurnMessage {
  const halves = promptHalves(turn);
  if (halves.stable === null) return { message: turn.system ? `${turn.system}\n\n${turn.text}` : turn.text, pending: null };
  const key = sessionFile ? JSON.stringify([turn.threadId, sessionFile]) : null;
  const { note, receipt } = splitSessionNote(halves.stable, halves.volatile, key ? readPromptSplitReceipt("pi", key) : null,
    Boolean(turn.mentionTurn), PI_PROMPT_RE_ANCHOR_TURNS);
  const message = withRosterNote(withContextNote(note, turn.text), turn.systemRoster ?? "", roster);
  return { message, pending: key ? { key, receipt } : null };
}
