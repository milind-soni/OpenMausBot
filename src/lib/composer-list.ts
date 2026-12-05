/** Marker at the start of a composer line: bullets or an ordered list (`1.` / `1)`). */
const LIST_LINE = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/;

export type ComposerListEdit = { text: string; caret: number };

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

/** Apply list continue/end for a composer Enter that is not sending. Returns true when handled. */
export function applyComposerListEnter(
  event: { key: string; preventDefault(): void; currentTarget: { selectionStart: number | null; selectionEnd: number | null } },
  text: string,
  caret: number,
  apply: (next: ComposerListEdit) => void,
): boolean {
  if (event.key !== "Enter") return false;
  const input = event.currentTarget;
  const at = input.selectionStart ?? caret;
  if (input.selectionEnd !== at) return false;
  const next = continueComposerList(text, at);
  if (!next) return false;
  event.preventDefault();
  apply(next);
  return true;
}

function nextListMarker(marker: string): string {
  const ordered = /^(\d+)([.)])$/.exec(marker);
  if (!ordered) return marker;
  return `${Number(ordered[1]) + 1}${ordered[2]}`;
}
