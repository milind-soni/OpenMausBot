import type { WireToolDiff } from "../../../shared/wire.ts";
import { mask } from "../../redact.ts";

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_MARKER_RE = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const HUNK_HEADER_RE = /^(@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)(.*)$/;

function maskBodyLine(body: string): string {
  return body.trim().length === 0 ? body : mask(body);
}

function nextPemState(line: string, inPem: boolean): boolean {
  if (!line.includes("PRIVATE KEY-----")) return inPem;
  PEM_MARKER_RE.lastIndex = 0;
  let state = inPem;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(line)) !== null) {
    state = match[0].startsWith("-----BEGIN ");
  }
  return state;
}

function maskPemLine(
  line: string,
  initialInPem: boolean,
): { text: string; inPem: boolean; hasMarker: boolean; maskedFullLine: boolean } {
  if (!line.includes("PRIVATE KEY-----")) {
    return {
      text: initialInPem ? maskBodyLine(line) : line,
      inPem: initialInPem,
      hasMarker: false,
      maskedFullLine: initialInPem,
    };
  }
  PEM_MARKER_RE.lastIndex = 0;
  let inPem = initialInPem;
  let pos = 0;
  let out = "";
  let hasMarker = false;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(line)) !== null) {
    hasMarker = true;
    const marker = match[0];
    const isBegin = marker.startsWith("-----BEGIN ");
    const segment = line.slice(pos, match.index);
    if (inPem) {
      const trimmed = segment.trim();
      out += trimmed ? (pos === 0 ? `${mask(trimmed)} ` : ` ${mask(trimmed)} `) : segment;
    } else {
      out += segment;
    }
    out += marker;
    inPem = isBegin;
    pos = match.index + marker.length;
  }
  if (!hasMarker) {
    return {
      text: initialInPem ? maskBodyLine(line) : line,
      inPem: initialInPem,
      hasMarker: false,
      maskedFullLine: initialInPem,
    };
  }
  const tail = line.slice(pos);
  if (inPem) {
    const trimmed = tail.trim();
    out += trimmed ? ` ${mask(trimmed)}` : tail;
  } else {
    out += tail;
  }
  return { text: out, inPem, hasMarker: true, maskedFullLine: false };
}

/** Returns 1-based flags marking lines entered inside a PEM private key body (including unclosed tails and closing END lines). */
export function pemBodyLineFlags(text: string, initialInPem = false): boolean[] {
  const flags: boolean[] = [false];
  if (text === "") return flags;
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  let inPem = initialInPem;
  for (const line of lines) {
    flags.push(inPem);
    inPem = nextPemState(line, inPem);
  }
  return flags;
}

export interface FilePemIndex {
  readonly spans: ReadonlyArray<readonly [number, number]>;
  inPemAtOffset(offset: number): boolean;
  snippetHitsPemBody(snippet: string): boolean;
}

function pemBodySpans(text: string): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  PEM_MARKER_RE.lastIndex = 0;
  let inPem = false;
  let spanStart = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(text)) !== null) {
    const marker = match[0];
    const isBegin = marker.startsWith("-----BEGIN ");
    const markerEnd = match.index + marker.length;
    if (isBegin) {
      if (!inPem) {
        inPem = true;
        spanStart = markerEnd;
        if (text.charCodeAt(spanStart) === 13 && text.charCodeAt(spanStart + 1) === 10) {
          spanStart += 2;
        } else if (text.charCodeAt(spanStart) === 10) {
          spanStart += 1;
        }
      }
    } else if (inPem) {
      if (markerEnd > spanStart) spans.push([spanStart, markerEnd]);
      inPem = false;
    }
  }
  if (inPem && text.length > spanStart) {
    spans.push([spanStart, text.length]);
  }
  return spans;
}

function offsetInSpans(spans: ReadonlyArray<readonly [number, number]>, offset: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = spans[mid]!;
    if (offset < start) hi = mid - 1;
    else if (offset >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

function snippetOverlapsSpans(
  fileText: string,
  spans: ReadonlyArray<readonly [number, number]>,
  snippet: string,
): boolean {
  if (!snippet || spans.length === 0) return false;
  let spanIdx = 0;
  let searchFrom = 0;
  while (spanIdx < spans.length) {
    const [spanStart, spanEnd] = spans[spanIdx]!;
    const minStart = spanStart - snippet.length + 1;
    if (searchFrom < minStart) searchFrom = minStart;
    if (searchFrom < 0) searchFrom = 0;
    if (searchFrom > fileText.length - snippet.length) return false;
    const idx = fileText.indexOf(snippet, searchFrom);
    if (idx === -1) return false;
    if (idx < spanEnd) return true;
    while (spanIdx < spans.length && spans[spanIdx]![1] <= idx) {
      spanIdx++;
    }
    if (spanIdx < spans.length && spans[spanIdx]![0] < idx + snippet.length) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

/** Precomputes sorted PEM private key body spans once per file for O(log K) offset queries and linear snippet checks. */
export function createFilePemIndex(fileText: string | undefined): FilePemIndex | undefined {
  if (!fileText || !PEM_BEGIN_RE.test(fileText)) return undefined;
  const spans = pemBodySpans(fileText);
  if (spans.length === 0) return undefined;
  return {
    spans,
    inPemAtOffset: (offset) => offsetInSpans(spans, offset),
    snippetHitsPemBody: (snippet) => snippetOverlapsSpans(fileText, spans, snippet),
  };
}

/** True when `text` is inside an unclosed PEM private key body upon entering 1-based `startLine`. */
export function inPemBeforeLine(text: string | undefined, startLine: number): boolean {
  if (!text || startLine <= 1 || !PEM_BEGIN_RE.test(text)) return false;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  let inPem = false;
  let pos = 0;
  let line = 1;
  while (line < startLine && pos <= end) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl > end ? end : nl;
    inPem = nextPemState(text.slice(pos, lineEnd), inPem);
    if (nl === -1 || nl >= end) break;
    pos = nl + 1;
    line++;
  }
  return inPem;
}

/** True when any occurrence of `snippet` in `fileText` touches a PEM private key body. */
export function snippetHitsPemBody(fileText: string | undefined, snippet: string): boolean {
  return createFilePemIndex(fileText)?.snippetHitsPemBody(snippet) ?? false;
}

/** Masks PEM private key body lines inside a hunk while keeping diff prefixes and line counts intact. */
export function maskHunkPemLines(
  hunk: { oldStart: number; newStart: number; lines: readonly string[] },
  oldPemFlags: readonly boolean[],
  newPemFlags: readonly boolean[],
): string[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map((line) => {
    if (line.startsWith("\\")) return line;
    const prefix = line[0];
    const body = line.slice(1);
    if (prefix === "-") {
      const inPem = oldPemFlags[oldLine] === true;
      oldLine++;
      return `-${maskPemLine(body, inPem).text}`;
    }
    if (prefix === "+") {
      const inPem = newPemFlags[newLine] === true;
      newLine++;
      return `+${maskPemLine(body, inPem).text}`;
    }
    if (prefix === " ") {
      const inPem = oldPemFlags[oldLine] === true || newPemFlags[newLine] === true;
      oldLine++;
      newLine++;
      return ` ${maskPemLine(body, inPem).text}`;
    }
    return line;
  });
}

function scrubText(body: string, scrub: (text: string) => string): string {
  const scrubbed = scrub(body);
  return scrubbed.includes("\n") ? scrubbed.replaceAll("\n", " ") : scrubbed;
}

function scrubSingleLine(body: string, scrub: (text: string) => string): string {
  return scrubText(maskPemLine(body, false).text, scrub);
}

/** Prefix-preserving, idempotent unified-diff redactor: masks secrets and multi-line PEM blocks without altering hunk counts. */
export function redactDiffPatch(patch: string, scrub: (text: string) => string): string {
  if (!patch) return patch;
  const lines = patch.split("\n");
  const out: string[] = [];
  let oldRemaining = 0;
  let newRemaining = 0;
  let inOldPem = false;
  let inNewPem = false;

  for (const line of lines) {
    const inHunkBody = oldRemaining > 0 || newRemaining > 0;
    if (!inHunkBody) {
      if (line === "\\ No newline at end of file") {
        out.push(line);
        continue;
      }
      if (line.startsWith("\\")) {
        out.push(`\\${scrubSingleLine(line.slice(1), scrub)}`);
        continue;
      }
      if (line.startsWith("diff --git ")) {
        inOldPem = false;
        inNewPem = false;
        out.push(`diff --git ${scrubSingleLine(line.slice(11), scrub)}`);
        continue;
      }
      if (line.startsWith("--- ")) {
        inOldPem = false;
        inNewPem = false;
        out.push(`--- ${scrubSingleLine(line.slice(4), scrub)}`);
        continue;
      }
      if (line.startsWith("+++ ")) {
        out.push(`+++ ${scrubSingleLine(line.slice(4), scrub)}`);
        continue;
      }
      const hunkMatch = HUNK_HEADER_RE.exec(line);
      if (hunkMatch) {
        oldRemaining = hunkMatch[3] !== undefined ? Number.parseInt(hunkMatch[3], 10) : 1;
        newRemaining = hunkMatch[5] !== undefined ? Number.parseInt(hunkMatch[5], 10) : 1;
        const tail = hunkMatch[6] ?? "";
        out.push(tail ? `${hunkMatch[1]}${scrubSingleLine(tail, scrub)}` : hunkMatch[1]!);
        continue;
      }
      out.push(scrubSingleLine(line, scrub));
      continue;
    }

    if (line === "\\ No newline at end of file") {
      out.push(line);
      continue;
    }
    if (line.startsWith("\\")) {
      out.push(`\\${scrubSingleLine(line.slice(1), scrub)}`);
      continue;
    }

    const prefix = line[0];
    const body = line.slice(1);

    if (prefix === "-") {
      if (oldRemaining > 0) oldRemaining--;
      const masked = maskPemLine(body, inOldPem);
      inOldPem = masked.inPem;
      out.push(`-${masked.maskedFullLine ? masked.text : scrubText(masked.text, scrub)}`);
      continue;
    }

    if (prefix === "+") {
      if (newRemaining > 0) newRemaining--;
      const masked = maskPemLine(body, inNewPem);
      inNewPem = masked.inPem;
      out.push(`+${masked.maskedFullLine ? masked.text : scrubText(masked.text, scrub)}`);
      continue;
    }

    if (prefix === " " || line === "") {
      if (oldRemaining > 0) oldRemaining--;
      if (newRemaining > 0) newRemaining--;
      if (line === "") {
        out.push("");
        continue;
      }
      const masked = maskPemLine(body, inOldPem || inNewPem);
      if (masked.hasMarker) {
        inOldPem = masked.inPem;
        inNewPem = masked.inPem;
      }
      out.push(` ${masked.maskedFullLine ? masked.text : scrubText(masked.text, scrub)}`);
      continue;
    }

    out.push(scrubSingleLine(line, scrub));
  }

  return out.join("\n");
}

export function sanitizeSingleLinePath(path: string): string {
  return path.replace(/[\r\n]+/gu, " ");
}

/** Redacts a path before flattening line breaks so multiline held credentials still match. */
export function redactSingleLinePath(path: string, scrub: (text: string) => string): string {
  return sanitizeSingleLinePath(maskPemLine(scrub(path), false).text);
}

/** Redacts both path and unified patch of a `WireToolDiff` while keeping diff structure idempotent. */
export function redactWireToolDiff(diff: WireToolDiff, scrub: (text: string) => string): WireToolDiff {
  return {
    ...diff,
    path: redactSingleLinePath(diff.path, scrub),
    patch: redactDiffPatch(diff.patch, scrub),
  };
}
