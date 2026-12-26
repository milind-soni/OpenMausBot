// What may be said of a reply that is still being written.
import { redactSecretsInText } from "../../shared/redact";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard";

export function speakableStreamText(buffer: string): string {
  const redacted = redactSecretsInText(buffer);
  for (const match of redacted.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g)) {
    const body = redacted.slice(match.index + match[0].length);
    if (!/-----END [A-Z ]*PRIVATE KEY-----/.test(body)) return redacted.slice(0, match.index);
  }
  return redacted;
}

const OPEN_TABLE_ROW = /(?:^|\n)[^\S\n]*\|[^\n]*$/;
const OPEN_LINK = /!?\[[^\]]*(?:\](?:\([^)]*)?)?$/;
/** Bold, italics, strikethrough or code that began in this paragraph and has not ended. */
const OPEN_MARK = /(?<![\w\\*_~`])([*_]{1,3}|~~|`+)(?=\S)(?:(?!\1|\n\n)[^])*$/;
/** Code is code right behind a letter too, up to the end of its line. */
const CODE = /`[^`\n]+`/g;
function beforeOpenCode(text: string): string {
  const line = text.lastIndexOf("\n") + 1;
  const open = text.slice(line).replace(CODE, (code) => " ".repeat(code.length)).indexOf("`");
  return open < 0 ? text : text.slice(0, line + open);
}
/** At the very end a marker can still open or close, or grow into a longer one. */
const LAST_MARK = /[*_~`]+$/;
/** A path is cut to its file name and a link to two words once they are whole. */
const OPEN_PATH = /(?:\bhttps?:[^\s)>]*|[\w.@/-]+)$/;

/** The same, without the end of the text whose sound its next characters can still change: markdown that is not
 * finished yet, and the harness's own messages an engine leaks into a reply. */
export function settledStreamText(buffer: string): string {
  return beforeOpenCode(speakableStreamText(stripLeakedSystemHarnessMessages(buffer)).replace(OPEN_TABLE_ROW, "").replace(OPEN_LINK, "").replace(OPEN_PATH, "").replace(LAST_MARK, "").replace(OPEN_MARK, ""));
}

/** The splitter joins a shorter sentence to the one before it. */
const SHORTEST_SENTENCE = 12;
/** It closes the first block near this length even with no sentence end in it. */
const LONGEST_FIRST_BLOCK = 100;

/** How far of `text` the splitter can have closed, given that it was already asked about the first `asked` characters:
 * past `asked` only when asking again can close more. */
export function closableLength(text: string, asked: number): number {
  let end = asked;
  for (const match of text.slice(asked).matchAll(/[.!?]["')\]]*\s+|\n+/g)) {
    const after = asked + match.index + match[0].length;
    if (text.length - after >= SHORTEST_SENTENCE) end = after;
  }
  return end > asked || text.length - asked < LONGEST_FIRST_BLOCK ? end : text.length;
}

/** The blocks no further writing can change. The last one still grows, and while the last sentence is short the splitter
 * may have cut the block it was joined to. */
export function settledBlocks(blocks: readonly string[]): string[] {
  const last = blocks.join(" ").split(/(?<=[.!?]["')\]]*)\s+/).at(-1) ?? "";
  return last.length < SHORTEST_SENTENCE ? [] : blocks.slice(0, -1);
}
