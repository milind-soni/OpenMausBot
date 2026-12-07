import type { PointedElement } from "./app-frame/point.ts";

export const FILE_COMMENT_LIMITS = {
  path: 1_024,
  quote: 1_000,
  sheet: 200,
  /** Characters of the file kept on each side of the quote, to find it again after an edit. */
  context: 32,
  note: 1_000,
  offset: 50_000_000,
} as const;

/** Where a comment sits: source lines and UTF-16 offsets for a text or code file, a page of a PDF, a cell or block of
 * cells of a spreadsheet ("B4" or "B2:C5"), or, for a Word file, the quote itself with the text around it. */
export type FileCommentAnchor =
  | { kind: "lines"; startLine: number; endLine: number; start: number; end: number }
  | { kind: "page"; page: number }
  | { kind: "cells"; sheet: string; cells: string }
  | { kind: "passage" };

/** One cell ("B4") or a block of cells ("B2:C5"), as a spreadsheet names them. */
export const CELLS = /^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/;

const ANCHOR_KINDS: readonly string[] = ["lines", "page", "cells", "passage"] satisfies FileCommentAnchor["kind"][];

/** A comment on a file in the right pane, as a send carries it (POST /api/bots/:id/messages `pointed`). */
export interface FileComment {
  kind: "file";
  /** Security: the conversation the comment was made in; the server refuses it in any other. */
  threadId: string;
  path: string;
  /** The selected text as the person saw it. */
  quote: string;
  /** Up to FILE_COMMENT_LIMITS.context characters of the file before and after the quote. */
  before: string;
  after: string;
  anchor: FileCommentAnchor;
  note: string;
}

export type PointedItem = PointedElement | FileComment;

/** A comment without its note, read back from the page's storage, which may hold anything. */
export function isStoredFileComment(value: unknown): value is Omit<FileComment, "note"> {
  if (!value || typeof value !== "object") return false;
  const comment = value as Record<string, unknown>;
  const anchor = comment.anchor as Record<string, unknown> | null | undefined;
  return comment.kind === "file" && ["threadId", "path", "quote", "before", "after"].every((field) => typeof comment[field] === "string")
    && ANCHOR_KINDS.includes(String(anchor?.kind));
}

export function isFileComment(item: PointedItem): item is FileComment {
  return "kind" in item && item.kind === "file";
}

/** Security: a selection is matched by walking the text, never by a regular expression, so no file can make the
 * match backtrack. These bound the work: the copies of the first word tried, and the run of space and markup allowed
 * between two words. */
const MATCH_STARTS_MAX = 2_000;
const GAP_MAX = 64;
const MARKS = new Set(["*", "_", "`", "~", "#", ">", "|", "[", "]", "!", "+", "-"]);
const isSpace = (char: string | undefined) => char !== undefined && /\s/u.test(char);
const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";

/** How many characters of Markdown markup or space start at `at`: one mark or space, a list number ("12."), or a link
 * target ("](url)"); 0 when the text there is not markup. */
function markupAt(text: string, at: number): number {
  const char = text[at];
  if (char === "]" && text[at + 1] === "(") {
    let end = at + 2;
    while (end < text.length && end - at <= GAP_MAX && text[end] !== ")" && !isSpace(text[end])) end += 1;
    if (text[end] === ")") return end - at + 1;
  }
  if (isSpace(char) || (char !== undefined && MARKS.has(char))) return 1;
  let end = at;
  while (isDigit(text[end])) end += 1;
  return end > at && (text[end] === "." || text[end] === ")") ? end - at + 1 : 0;
}

const spaceAt = (text: string, at: number) => (isSpace(text[at]) ? 1 : 0);

export interface QuoteSpan { start: number; end: number }

/** Every place, overlapping ones included, where `quote`'s words occur in order in `text` with only space, or with
 * `markup` also Markdown marks, between them: at least one character of it when `markup`, any amount otherwise. */
export function quoteSpans(text: string, quote: string, markup: boolean): QuoteSpan[] {
  const words = quote.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first) return [];
  const gapAt = markup ? markupAt : spaceAt;
  const spans: QuoteSpan[] = [];
  let tried = 0;
  for (let start = text.indexOf(first); start !== -1 && tried < MATCH_STARTS_MAX; start = text.indexOf(first, start + 1), tried += 1) {
    let at = start + first.length;
    for (let index = 1; index < words.length && at !== -1; index += 1) {
      const word = words[index]!;
      let next = at;
      let found = -1;
      if (!markup && text.startsWith(word, next)) found = next;
      while (found === -1 && next - at < GAP_MAX) {
        const step = gapAt(text, next);
        if (!step) break;
        next += step;
        if (text.startsWith(word, next)) found = next;
      }
      at = found === -1 ? -1 : found + word.length;
    }
    if (at !== -1) spans.push({ start, end: at });
  }
  return spans;
}

const letters = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

function sharedEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function sharedStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

export interface QuoteMatch {
  start: number;
  end: number;
  /** Another copy agreed with the surroundings just as well, so `near` decided. */
  ambiguous: boolean;
}

/** Where the quote is in the source, matched word by word so Markdown marks and line breaks between words still match.
 * Among several matches the one whose surroundings agree best with `before` and `after` wins, then the one closest to
 * `near` (a source offset). null when it is gone. */
export function locateQuote(source: string, quote: string, before: string, after: string, near = 0): QuoteMatch | null {
  const wantBefore = letters(before);
  const wantAfter = letters(after);
  let best: { start: number; end: number; score: number; distance: number } | null = null;
  let ambiguous = false;
  for (const { start, end } of quoteSpans(source, quote, true)) {
    const score = sharedEnd(letters(source.slice(Math.max(0, start - 4 * FILE_COMMENT_LIMITS.context), start)), wantBefore)
      + sharedStart(letters(source.slice(end, end + 4 * FILE_COMMENT_LIMITS.context)), wantAfter);
    const distance = Math.abs(start - near);
    if (best && score === best.score) ambiguous = true;
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      if (best && score > best.score) ambiguous = false;
      best = { start, end, score, distance };
    }
  }
  return best && { start: best.start, end: best.end, ambiguous };
}

export function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf("\n"); i !== -1 && i < offset; i = source.indexOf("\n", i + 1)) line += 1;
  return line;
}

/** The comment's anchor and context for where its quote now sits in `source`; null when the quote is gone. */
export function anchorIn(source: string, quote: string, before: string, after: string, near = 0): (Pick<FileComment, "anchor" | "before" | "after"> & { ambiguous: boolean }) | null {
  const found = locateQuote(source, quote, before, after, near);
  if (!found) return null;
  return {
    ambiguous: found.ambiguous,
    anchor: { kind: "lines", startLine: lineAt(source, found.start), endLine: lineAt(source, Math.max(found.start, found.end - 1)), start: found.start, end: found.end },
    before: source.slice(Math.max(0, found.start - FILE_COMMENT_LIMITS.context), found.start),
    after: source.slice(found.end, found.end + FILE_COMMENT_LIMITS.context),
  };
}

/** Where a comment sits, in words for the model; "" for a Word passage, which its quote places. */
export function fileCommentPlace(anchor: FileCommentAnchor): string {
  if (anchor.kind === "page") return `page ${anchor.page}`;
  if (anchor.kind === "cells") return `sheet "${anchor.sheet}", ${anchor.cells.includes(":") ? "cells" : "cell"} ${anchor.cells}`;
  if (anchor.kind === "passage") return "";
  return anchor.startLine === anchor.endLine ? `line ${anchor.startLine}` : `lines ${anchor.startLine}–${anchor.endLine}`;
}
