import type { WireToolDiff } from "../../../shared/wire-tool.ts";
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
    if (inPem && !isBegin) {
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

/** True when `text` is inside an unclosed PEM private key body upon entering 1-based `startLine`. */
export function inPemBeforeLine(text: string | undefined, startLine: number): boolean {
  if (!text || startLine <= 1) return false;
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const limit = Math.min(startLine - 1, lines.length);
  let inPem = false;
  for (let i = 0; i < limit; i++) {
    inPem = nextPemState(lines[i]!, inPem);
  }
  return inPem;
}

function rangeHitsLinePem(line: string, start: number, end: number): boolean {
  if (!line.includes("PRIVATE KEY-----")) return false;
  PEM_MARKER_RE.lastIndex = 0;
  let inPem = false;
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(line)) !== null) {
    const marker = match[0];
    const isBegin = marker.startsWith("-----BEGIN ");
    const markerEnd = match.index + marker.length;
    if (inPem && !isBegin && start < markerEnd && end > pos) return true;
    inPem = isBegin;
    pos = markerEnd;
  }
  return inPem && start < line.length && end > pos;
}

/** True when any occurrence of `snippet` in `fileText` touches a PEM private key body. */
export function snippetHitsPemBody(fileText: string | undefined, snippet: string): boolean {
  if (!fileText || !snippet || !PEM_BEGIN_RE.test(fileText)) return false;
  const flags = pemBodyLineFlags(fileText);
  const lines = (fileText.endsWith("\n") ? fileText.slice(0, -1) : fileText).split("\n");
  let searchFrom = 0;
  let cursor = 0;
  let line = 1;
  let lineStart = 0;

  while (searchFrom <= fileText.length - snippet.length) {
    const idx = fileText.indexOf(snippet, searchFrom);
    if (idx === -1) return false;
    while (cursor < idx) {
      if (fileText.charCodeAt(cursor) === 10) {
        line++;
        lineStart = cursor + 1;
      }
      cursor++;
    }
    let scanLine = line;
    let scanLineStart = lineStart;
    const matchEnd = idx + snippet.length;
    for (let pos = idx; pos < matchEnd; ) {
      if (flags[scanLine] === true) return true;
      const rawLine = lines[scanLine - 1];
      if (rawLine !== undefined) {
        const lineMatchStart = pos - scanLineStart;
        const lineMatchEnd = Math.min(matchEnd, scanLineStart + rawLine.length) - scanLineStart;
        if (rangeHitsLinePem(rawLine, lineMatchStart, lineMatchEnd)) return true;
      }
      const nl = fileText.indexOf("\n", pos);
      if (nl === -1 || nl >= matchEnd - 1) break;
      pos = nl + 1;
      scanLine++;
      scanLineStart = pos;
    }
    searchFrom = idx + 1;
  }
  return false;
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
      if (line.startsWith("\\")) {
        out.push(line);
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

    if (line.startsWith("\\")) {
      out.push(line);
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

/** Redacts both path and unified patch of a `WireToolDiff` while keeping diff structure idempotent. */
export function redactWireToolDiff(diff: WireToolDiff, scrub: (text: string) => string): WireToolDiff {
  return {
    ...diff,
    path: scrub(diff.path),
    patch: redactDiffPatch(diff.patch, scrub),
  };
}
