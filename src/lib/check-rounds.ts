// Check before done sends an answer back for fixing with a line that carries `checkRound`; the fixed answer follows it.
import { changeListOpen, splitChangeList } from "../../shared/check-work.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";

/** The bot's own answer lines a later check sent back for fixing, by message id, with that check's round: each answer
 * line since the person last wrote, up to a line with `checkRound`, once a fixed answer follows that line. An answer
 * whose fix wrote no answer (it failed, was stopped, or gave only its list of changes, in one message or several) is the one the person gets, so it stays whole. */
export function earlierAnswers(messages: readonly Message[]): ReadonlyMap<string, number> {
  const earlier = new Map<string, number>();
  let answer: string[] = [], sentBack: { ids: string[]; round: number; fix: string } | null = null;
  for (const message of messages) {
    if (message.role === "user") {
      answer = [];
      sentBack = null;
    } else if (message.checkRound) {
      sentBack = { ids: answer, round: message.checkRound, fix: "" };
      answer = [];
    } else if (message.role === "bot" && message.kind === "text" && !message.from) {
      const text: string = sentBack ? `${sentBack.fix}\n\n${message.text ?? ""}` : message.text ?? "";
      if (!(sentBack ? splitChangeList(text).answer : text).trim()) {
        if (sentBack) sentBack.fix = text;
        continue;
      }
      for (const id of sentBack?.ids ?? []) earlier.set(id, sentBack!.round);
      sentBack = null;
      answer.push(message.id);
    }
  }
  return earlier;
}

/** The lines a fix wrote, by message id, each with whether an earlier line of that fix left its list of changes open.
 * Only these hide a list: anywhere else the same tag is the bot's own words. */
export function fixLines(messages: readonly Message[]): ReadonlyMap<string, boolean> {
  const lines = new Map<string, boolean>();
  let fixing = false, open = false;
  for (const message of messages) {
    if (message.role === "user" || message.checkRound || message.checkChanges !== undefined) {
      fixing = message.role !== "user" && Boolean(message.checkRound);
      open = false;
    } else if (fixing && message.role === "bot" && message.kind === "text" && !message.from) {
      lines.set(message.id, open);
      open = changeListOpen(message.text ?? "", open);
    }
  }
  return lines;
}
