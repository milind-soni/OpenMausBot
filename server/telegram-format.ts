import { fromMarkdown } from "mdast-util-from-markdown";

type MarkdownNode = { type: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: readonly MarkdownNode[] };

export type TelegramEntity = { type: "bold"; offset: number; length: number };

/** Render only CommonMark strong spans, never Markdown/HTML links or control syntax. Offsets are UTF-16, as Telegram expects. */
export function telegramFormat(source: string): { text: string; entities?: TelegramEntity[] } {
  if (!source.includes("**") && !source.includes("__")) return { text: source };
  const spans: Array<[number, number]> = [];
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (node.type === "strong" && start !== undefined && end !== undefined && end - start > 4) {
      spans.push([start, end]);
      return; // An inner strong span is already covered.
    }
    if (node.children) for (const child of node.children) visit(child);
  };
  visit(fromMarkdown(source));
  const entities: TelegramEntity[] = [];
  let text = "", at = 0;
  for (const [start, end] of spans) {
    const inner = source.slice(start + 2, end - 2);
    if (!inner.trim() || entities.length >= 100) continue;
    text += source.slice(at, start);
    const offset = text.length + inner.length - inner.trimStart().length;
    entities.push({ type: "bold", offset, length: inner.trim().length });
    text += inner;
    at = end;
  }
  return entities.length ? { text: text + source.slice(at), entities } : { text: source };
}
