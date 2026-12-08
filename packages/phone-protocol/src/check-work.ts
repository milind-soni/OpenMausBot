/** Check before done, a bot's setting (`WireBot.checkWork`). Present: an answer that finishes the person's request in
 * the bot's own chat is checked against that request before it is final; absent or null: off. */
export interface CheckWork {
  /** The bot that checks. Absent: a thread of the bot's own on another provider's model, or on its own model when no
   * other is connected. */
  checker?: string;
}

/** Rounds of check and fix one answer gets at most. */
export const CHECK_WORK_ROUNDS = 3;
/** How long one answer's checks may take in all before it is delivered as not checked. */
export const CHECK_WORK_MAX_MS = 30 * 60_000;

/** The tag a fix turn puts its list of what it changed in: the list is read folded under the check's closing line,
 * never as part of the answer. */
export const CHECK_CHANGES_TAG = "what-changed";
const CHANGES_BLOCK = new RegExp(`<${CHECK_CHANGES_TAG}>([\\s\\S]*?)(?:</${CHECK_CHANGES_TAG}>|$)`, "gi");
// A closing tag with no opening tag before it: the block began in an earlier message of the same reply.
const CHANGES_TAIL = new RegExp(`^(?:(?!<${CHECK_CHANGES_TAG}>)[\\s\\S])*?</${CHECK_CHANGES_TAG}>`, "i");

/** An answer without its change lists, and those lists' text. A block still being written (no closing tag yet) is
 * hidden too, so a live reply never shows it, and so is the rest of a block an earlier message of the reply opened. */
export function splitChangeList(text: string): { answer: string; changes: string } {
  const lists: string[] = [];
  const answer = text.replace(CHANGES_TAIL, (match) => {
    const list = match.slice(0, -`</${CHECK_CHANGES_TAG}>`.length).trim();
    if (list) lists.push(list);
    return "";
  }).replace(CHANGES_BLOCK, (_match, list: string) => {
    if (list.trim()) lists.push(list.trim());
    return "";
  });
  return lists.length || answer !== text ? { answer: answer.trim(), changes: lists.join("\n\n") } : { answer: text, changes: "" };
}
