import { fromMarkdown } from "mdast-util-from-markdown";

export function listNewline(text: string, start: number, end: number) {
  if (start !== end) return null;
  const lineStart = text.slice(0, start).lastIndexOf("\n") + 1;
  const newline = text.indexOf("\n", start);
  const lineEnd = newline < 0 ? text.length : newline;
  const line = text.slice(lineStart, lineEnd);
  const marker = /^([ \t]*)([-+*]|(\d{1,9})([.)]))[ \t]+/.exec(line);
  if (!marker || start < lineStart + marker[0].length) return null;

  const [, indent, bullet, number, delimiter] = marker;
  const markerOffset = lineStart + indent.length;
  let node = fromMarkdown(text.slice(0, lineEnd)).children.at(-1);
  while (node?.type === "list" || node?.type === "listItem") {
    if (node.type === "listItem" && node.position?.start.offset === markerOffset) {
      if (!line.slice(marker[0].length).trim()) return { start: lineStart, end: lineEnd, insert: "" };
      if (number === "999999999") return null;
      const next = number ? String(Number(number) + 1).padStart(number.length, "0") + delimiter : bullet;
      return { start, end, insert: `\n${indent}${next} ` };
    }
    node = node.children.at(-1);
  }
  return null;
}

export function continueComposerList(input: HTMLTextAreaElement, editText: (text: string) => void) {
  const edit = listNewline(input.value, input.selectionStart, input.selectionEnd);
  if (!edit) return false;
  input.setSelectionRange(edit.start, edit.end);
  // Native editing commands keep the list edit in the textarea's undo history.
  if (!input.ownerDocument.execCommand?.(edit.insert ? "insertText" : "delete", false, edit.insert)) {
    input.setRangeText(edit.insert, edit.start, edit.end, "end");
    editText(input.value);
  }
  return true;
}
