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
/** At the very end a marker can still open or close, or grow into a longer one. */
const LAST_MARK = /[*_~`]+$/;

/** The same, without the end of the text whose sound its next characters can still change: markdown that is not
 * finished yet, and the harness's own messages an engine leaks into a reply. */
export function settledStreamText(buffer: string): string {
  return speakableStreamText(stripLeakedSystemHarnessMessages(buffer)).replace(OPEN_TABLE_ROW, "").replace(OPEN_LINK, "").replace(LAST_MARK, "").replace(OPEN_MARK, "");
}

/** The splitter joins a shorter sentence to the one before it. */
const SHORTEST_SENTENCE = 12;

/** The blocks no further writing can change. The last one still grows, and while the last sentence is short the splitter
 * may have cut the block it was joined to. */
export function settledBlocks(blocks: readonly string[]): string[] {
  const last = blocks.join(" ").split(/(?<=[.!?]["')\]]*)\s+/).at(-1) ?? "";
  return last.length < SHORTEST_SENTENCE ? [] : blocks.slice(0, -1);
}
