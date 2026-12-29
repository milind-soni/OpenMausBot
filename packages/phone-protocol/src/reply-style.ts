/** An absent style means "default". */
export const REPLY_STYLES = ["default", "conversational"] as const;
export type ReplyStyle = (typeof REPLY_STYLES)[number];

export function isConversational(style: ReplyStyle | undefined): boolean {
  return style === "conversational";
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_OR_TABLE = /^ {0,3}([-*+]\s|\d{1,3}[.)]\s|\|)/;

export interface ReplyPart {
  text: string;
  /** Where `text` starts in the reply, so a part's markdown positions map back onto the whole message. */
  start: number;
}

/** Splits on blank lines but never inside a code fence, and keeps one loose list or table together. An unclosed fence keeps the rest in the last part, so finished parts never change. */
export function splitConversationalReply(text: string): string[] {
  return splitConversationalReplyParts(text).map((part) => part.text);
}

/** {@link splitConversationalReply}, with each part's start in the reply. Each part is the reply's own text from its start. */
export function splitConversationalReplyParts(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let current: string[] = [];
  let currentStart = 0;
  let at = 0;
  let fence: string | null = null;
  const flush = () => {
    // Leading indentation can make a code block, so only trailing space goes.
    const block = current.join("\n").trimEnd();
    current = [];
    if (!block.trim()) return;
    const prev = parts.at(-1);
    if (prev !== undefined && LIST_OR_TABLE.test(block) && LIST_OR_TABLE.test(prev.text.split("\n").at(-1) ?? "")) {
      prev.text = text.slice(prev.start, currentStart + block.length);
    } else parts.push({ text: block, start: currentStart });
  };
  const add = (line: string, lineStart: number) => {
    if (!current.length) currentStart = lineStart;
    current.push(line);
  };
  for (const line of text.split("\n")) {
    const lineStart = at;
    at += line.length + 1;
    const open = FENCE.exec(line);
    if (fence) {
      add(line, lineStart);
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim() === open[1]) fence = null;
      continue;
    }
    if (open) {
      fence = open[1];
      add(line, lineStart);
      continue;
    }
    if (!line.trim()) flush();
    else add(line, lineStart);
  }
  flush();
  return parts;
}
