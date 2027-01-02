import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

/** Marker at the start of a composer line: bullets or an ordered list (`1.` / `1)`). */
const LIST_LINE = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/;
const INDENT_UNIT = "  ";

export type ComposerListEdit = { text: string; caret: number };

type ComposerListKeyEvent = {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
  currentTarget: { selectionStart: number | null; selectionEnd: number | null };
};

/** Continue or end a Markdown list when Enter would insert a newline. Null when the line is not a list item. */
export function continueComposerList(text: string, caret: number): ComposerListEdit | null {
  const at = Math.max(0, Math.min(caret, text.length));
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const lineBreak = text.indexOf("\n", at);
  const lineEnd = lineBreak < 0 ? text.length : lineBreak;
  const match = LIST_LINE.exec(text.slice(lineStart, lineEnd));
  if (!match) return null;
  const [, indent = "", marker, gap = " ", body = ""] = match;
  const bodyStart = lineStart + indent.length + marker.length + gap.length;
  // Caret inside the marker prefix would turn the marker into item text; leave that to the native newline.
  if (body.trim() !== "" && at < bodyStart) return null;
  if (body.trim() === "") {
    return { text: `${text.slice(0, lineStart)}${indent}${text.slice(lineEnd)}`, caret: lineStart + indent.length };
  }
  const inserted = `\n${indent}${nextListMarker(marker)}${gap}`;
  return { text: `${text.slice(0, at)}${inserted}${text.slice(at)}`, caret: at + inserted.length };
}

/** Indent or outdent the list item on the caret's line. Null when the line is not a list item or outdent has nowhere to go. */
export function indentComposerList(text: string, caret: number, delta: 1 | -1): ComposerListEdit | null {
  const at = Math.max(0, Math.min(caret, text.length));
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const lineBreak = text.indexOf("\n", at);
  const lineEnd = lineBreak < 0 ? text.length : lineBreak;
  const match = LIST_LINE.exec(text.slice(lineStart, lineEnd));
  if (!match) return null;
  const [, indent = "", marker, gap = " ", body = ""] = match;
  if (delta > 0) {
    return {
      text: `${text.slice(0, lineStart)}${INDENT_UNIT}${indent}${marker}${gap}${body}${text.slice(lineEnd)}`,
      caret: at + INDENT_UNIT.length,
    };
  }
  const cut = outdentLength(indent);
  if (cut === 0) return null;
  return {
    text: `${text.slice(0, lineStart)}${indent.slice(cut)}${marker}${gap}${body}${text.slice(lineEnd)}`,
    caret: Math.max(lineStart, at - cut),
  };
}

function inFencedCode(text: string, at: number): boolean {
  if (!/`{3}|~{3}/.test(text)) return false;
  const end = text.indexOf("\n", at);
  let node: Nodes | undefined = fromMarkdown(end < 0 ? text : text.slice(0, end));
  while (node && "children" in node) node = node.children.at(-1);
  const start = node?.position?.start.offset;
  return node?.type === "code" && start !== undefined && /^(?:`{3}|~{3})/.test(text.slice(start));
}

/** Apply list continue/end for Enter, or indent/outdent for Tab / Shift+Tab. Returns true when handled. */
export function applyComposerListKey(
  event: ComposerListKeyEvent,
  text: string,
  caret: number,
  apply: (next: ComposerListEdit) => void,
): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  const input = event.currentTarget;
  const at = input.selectionStart ?? caret;
  if (input.selectionEnd !== at) return false;
  const next =
    event.key === "Enter" ? continueComposerList(text, at)
    : event.key === "Tab" ? indentComposerList(text, at, event.shiftKey ? -1 : 1)
    : null;
  if (!next || inFencedCode(text, at)) return false;
  event.preventDefault();
  apply(next);
  return true;
}

function outdentLength(indent: string): number {
  if (indent.startsWith("\t")) return 1;
  if (indent.startsWith(INDENT_UNIT)) return INDENT_UNIT.length;
  if (indent.startsWith(" ")) return 1;
  return 0;
}

function nextListMarker(marker: string): string {
  const ordered = /^(\d+)([.)])$/.exec(marker);
  if (!ordered) return marker;
  return `${Number(ordered[1]) + 1}${ordered[2]}`;
}
