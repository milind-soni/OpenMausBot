const TABLE_DIVIDER = /^ {0,3}\|? *:?-{3,}:? *\|/m;
const BLOCK_MARKDOWN = [
  /^ {0,3}(?:[-*+]|\d{1,3}[.)]) \S/m,
  /^ {0,3}#{1,6} \S/m,
  /^ {0,3}(?:```|~~~)/m,
  /^ {0,3}> ?\S/m,
  TABLE_DIVIDER,
];

/** A reply with block markdown (a list, heading, code, quote or table) reads as a document, not a chat line. */
export function isFormattedReply(text: string): boolean {
  return BLOCK_MARKDOWN.some((pattern) => pattern.test(text));
}

/** A formatted reply reads at prose width; one with a table takes the message's full width so every column shows,
 * and its prose runs to the same edge as its widest table. */
export function formattedReplyWidth(text: string): string {
  return TABLE_DIVIDER.test(text)
    ? "chat-wide w-full max-w-[var(--chat-card-pct)]"
    : "w-full max-w-[min(var(--chat-prose-max),var(--chat-card-pct))]";
}

export interface ReplyBlock {
  kind: "prose" | "table" | "tasks";
  text: string;
}

const PIPE_ROW = /^ {0,3}\|/;
const DELIMITER_ROW = /^ {0,3}\|?(?: *:?-+:? *\|)+(?: *:?-+:? *)?$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const TASK_ITEM = /^ {0,3}[-*+] \[[ xX]\](?: |$)/;
const LIST_ITEM = /^ {0,3}[-*+] /;
const INDENTED = /^(?: {2,}|\t)\S/;

function tableEnd(lines: readonly string[], index: number): number | null {
  if (!PIPE_ROW.test(lines[index]!) || !DELIMITER_ROW.test(lines[index + 1] ?? "")) return null;
  let end = index + 2;
  while (end < lines.length && PIPE_ROW.test(lines[end]!)) end++;
  return end;
}

/** Where a top-level list of nothing but task items ends; null when the list also holds plain items or code. */
function tasksEnd(lines: readonly string[], index: number, before: readonly string[]): number | null {
  if (!TASK_ITEM.test(lines[index]!)) return null;
  const previous = before.findLast((line) => line.trim());
  if (previous && (LIST_ITEM.test(previous) || INDENTED.test(previous))) return null;
  let end = index + 1;
  for (let at = end; at < lines.length; at++) {
    const line = lines[at]!;
    if (!line.trim()) continue;
    if (FENCE.test(line)) return null;
    if (TASK_ITEM.test(line) || INDENTED.test(line)) end = at + 1;
    else if (LIST_ITEM.test(line)) return null;
    else break;
  }
  return end;
}

/** Splits a reply into prose, its tables and its task lists, so Simple mode can draw each of those as its own card. A
 * table starts at a top-level line opening with "|" that a delimiter row follows, and runs while its lines open with
 * "|"; a task list is a top-level list whose every item is a task. Nothing inside a code fence counts. While the reply
 * is still `arriving`, a table or task list with nothing after it yet stays in the prose. A reply with neither comes
 * back as one prose block. */
export function splitReplyBlocks(text: string, arriving = false): ReplyBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: ReplyBlock[] = [];
  const push = (kind: ReplyBlock["kind"], chunk: string[]) => {
    const body = chunk.join("\n").replace(/^\n+|\n+$/g, "");
    if (!body.trim()) return;
    const last = blocks.at(-1);
    if (kind === "prose" && last?.kind === "prose") last.text = `${last.text}\n\n${body}`;
    else blocks.push({ kind, text: body });
  };
  let prose: string[] = [];
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const match = FENCE.exec(line);
    const marker = match?.[1];
    if (match && marker) {
      const suffix = match[2] ?? "";
      if (!fence) {
        if (marker[0] === "~" || !suffix.includes("`")) fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(suffix)) {
        fence = null;
      }
    }
    const table = fence || marker ? null : tableEnd(lines, index);
    const end = fence || marker ? null : table ?? tasksEnd(lines, index, prose);
    if (end === null || (arriving && lines.slice(end).every((rest) => !rest.trim()))) {
      prose.push(line);
      continue;
    }
    push("prose", prose);
    prose = [];
    push(table === null ? "tasks" : "table", lines.slice(index, end));
    index = end - 1;
  }
  push("prose", prose);
  return blocks.length ? blocks : [{ kind: "prose", text }];
}
