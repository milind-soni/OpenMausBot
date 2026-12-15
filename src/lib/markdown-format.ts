export type MarkdownFormat = "bold" | "italic" | "code" | "link" | "heading" | "bullet" | "numbered" | "checklist";

export interface FormatResult {
  text: string;
  start: number;
  end: number;
}

const MARKS: Partial<Record<MarkdownFormat, string>> = { bold: "**", italic: "*", code: "`" };

const LIST_PREFIX = /^(?:[-*+] \[[ xX]\] |[-*+] |\d+[.)] )/;

const LINE_FORMATS: Partial<Record<MarkdownFormat, { own: RegExp; strip: RegExp; make: (n: number) => string }>> = {
  heading: { own: /^## /, strip: /^#{1,6} /, make: () => "## " },
  bullet: { own: /^[-*+] (?!\[[ xX]\] )/, strip: LIST_PREFIX, make: () => "- " },
  numbered: { own: /^\d+[.)] /, strip: LIST_PREFIX, make: (n) => `${n}. ` },
  checklist: { own: /^[-*+] \[[ xX]\] /, strip: LIST_PREFIX, make: () => "- [ ] " },
};

const lineStart = (text: string, at: number): number => (at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1);

const lineEnd = (text: string, at: number): number => {
  const found = text.indexOf("\n", at);
  return found === -1 ? text.length : found;
};

function isMarkedAround(before: string, after: string, mark: string): boolean {
  if (mark === "*") return /(?:^|[^*])(?:\*\*)*\*$/.test(before) && /^\*(?:\*\*)*(?:[^*]|$)/.test(after);
  return before.endsWith(mark) && after.startsWith(mark);
}

function isMarkedInside(inside: string, mark: string): boolean {
  if (inside.length < mark.length * 2 || !inside.startsWith(mark) || !inside.endsWith(mark)) return false;
  return mark !== "*" || (!inside.startsWith("**") && !inside.endsWith("**"));
}

function toggleMark(text: string, from: number, to: number, mark: string): FormatResult {
  let start = from;
  let end = to;
  while (start < end && /\s/.test(text[start]!)) start += 1;
  while (end > start && /\s/.test(text[end - 1]!)) end -= 1;
  const before = text.slice(0, start);
  const inside = text.slice(start, end);
  const after = text.slice(end);
  const size = mark.length;
  if (isMarkedAround(before, after, mark)) {
    return { text: before.slice(0, -size) + inside + after.slice(size), start: start - size, end: end - size };
  }
  if (isMarkedInside(inside, mark)) {
    const bare = inside.slice(size, -size);
    return { text: before + bare + after, start, end: start + bare.length };
  }
  return { text: `${before}${mark}${inside}${mark}${after}`, start: start + size, end: end + size };
}

function makeLink(text: string, start: number, end: number): FormatResult {
  const inside = text.slice(start, end);
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (/^https?:\/\/\S+$/.test(inside)) return { text: `${before}[](${inside})${after}`, start: start + 1, end: start + 1 };
  const caret = inside === "" ? start + 1 : start + inside.length + 3;
  return { text: `${before}[${inside}]()${after}`, start: caret, end: caret };
}

function toggleLines(text: string, start: number, end: number, format: MarkdownFormat): FormatResult {
  const rule = LINE_FORMATS[format]!;
  const first = lineStart(text, start);
  const reach = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const last = lineEnd(text, reach);
  const lines = text.slice(first, last).split("\n");
  const filled = lines.filter((line) => line.trim() !== "");
  const targets = filled.length > 0 ? new Set(filled) : new Set(lines);
  const split = (line: string): [string, string] => {
    const indent = /^\s*/.exec(line)![0];
    return [indent, line.slice(indent.length)];
  };
  const removing = [...targets].every((line) => rule.own.test(split(line)[1]));
  let number = 0;
  const changed = lines.map((line) => {
    if (!targets.has(line) || (filled.length > 0 && line.trim() === "")) return line;
    const [indent, rest] = split(line);
    if (removing) return indent + rest.replace(rule.own, "");
    number += 1;
    return indent + rule.make(number) + rest.replace(rule.strip, "");
  });
  const block = changed.join("\n");
  const result = text.slice(0, first) + block + text.slice(last);
  if (start === end) {
    const caret = Math.max(first, start + (changed[0]!.length - lines[0]!.length));
    return { text: result, start: caret, end: caret };
  }
  return { text: result, start: first, end: first + block.length };
}

export function applyMarkdownFormat(text: string, start: number, end: number, format: MarkdownFormat): FormatResult {
  const mark = MARKS[format];
  if (mark) return toggleMark(text, start, end, mark);
  if (format === "link") return makeLink(text, start, end);
  return toggleLines(text, start, end, format);
}

export function changedRange(before: string, after: string): { from: number; to: number; insert: string } {
  const shortest = Math.min(before.length, after.length);
  let from = 0;
  while (from < shortest && before[from] === after[from]) from += 1;
  let tail = 0;
  while (tail < shortest - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
}

export function splitFrontmatter(text: string): { frontmatter: string | null; body: string } {
  const found = /^﻿?---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!found) return { frontmatter: null, body: text };
  return { frontmatter: found[1] ?? "", body: text.slice(found[0].length) };
}

export function previewSource(text: string): string {
  const { frontmatter, body } = splitFrontmatter(text);
  if (frontmatter === null) return text;
  if (frontmatter.trim() === "") return body;
  const longest = (frontmatter.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}yaml\n${frontmatter}\n${fence}\n\n${body}`;
}
