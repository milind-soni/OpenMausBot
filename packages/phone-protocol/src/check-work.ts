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

function trimEdgeBlankLines(text: string): string {
  let start = 0, lineStart = 0, found = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) continue;
    if (code === 13 || code === 10) {
      if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
      lineStart = i + 1;
      continue;
    }
    start = lineStart;
    found = true;
    break;
  }
  if (!found) return "";
  let end = text.length, lineEnd = text.length;
  for (let i = text.length - 1; i >= start; i--) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) continue;
    if (code === 13 || code === 10) {
      if (code === 10 && i > start && text.charCodeAt(i - 1) === 13) i--;
      lineEnd = i;
      continue;
    }
    end = lineEnd;
    break;
  }
  return text.slice(start, end);
}

/** A fix's answer without its change lists, and those lists' text. A block still being written (no closing tag yet) is
 * hidden too, so a live reply never shows it. `open`: an earlier message of the fix opened a list and did not close it. */
export function splitChangeList(
  text: string,
  open = false,
  options?: { preserveIndentation?: boolean },
): { answer: string; changes: string } {
  const lists: string[] = [];
  const whole = open ? `<${CHECK_CHANGES_TAG}>${text}` : text;
  const answer = whole.replace(CHANGES_BLOCK, (_match, list: string) => {
    if (list.trim()) lists.push(list.trim());
    return "";
  });
  if (answer === text) return { answer, changes: "" };
  return { answer: options?.preserveIndentation ? trimEdgeBlankLines(answer) : answer.trim(), changes: lists.join("\n\n") };
}

/** Whether a list is still open after this message of a fix, given whether one was open before it. */
export function changeListOpen(text: string, open = false): boolean {
  const lower = text.toLowerCase();
  const from = lower.lastIndexOf(`<${CHECK_CHANGES_TAG}>`), to = lower.lastIndexOf(`</${CHECK_CHANGES_TAG}>`);
  return from === to ? open : from > to;
}
