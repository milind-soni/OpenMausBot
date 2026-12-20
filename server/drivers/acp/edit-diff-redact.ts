import type { WireToolDiff } from "../../../shared/wire-tool.ts";
import { mask } from "../../redact.ts";

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/;
const SINGLE_LINE_PEM_RE = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;
const HUNK_HEADER_RE = /^(@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)(.*)$/;

function maskInlinePem(line: string): string {
  return line.replace(SINGLE_LINE_PEM_RE, (_full, begin: string, body: string, end: string) => {
    const trimmed = body.trim();
    return trimmed ? `${begin} ${mask(trimmed)} ${end}` : `${begin}${body}${end}`;
  });
}

function maskBodyLine(body: string): string {
  return body.trim().length === 0 ? body : mask(body);
}

/** Returns 1-based flags marking lines strictly inside a PEM private key body (including unclosed tails). */
export function pemBodyLineFlags(text: string, initialInPem = false): boolean[] {
  const flags: boolean[] = [false];
  if (text === "") return flags;
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  let inPem = initialInPem;
  for (const line of lines) {
    const hasBegin = PEM_BEGIN_RE.test(line);
    const hasEnd = PEM_END_RE.test(line);
    if (hasBegin && hasEnd) {
      flags.push(false);
      inPem = false;
      continue;
    }
    if (hasBegin) {
      flags.push(false);
      inPem = true;
      continue;
    }
    if (hasEnd) {
      flags.push(false);
      inPem = false;
      continue;
    }
    flags.push(inPem);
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
    const line = lines[i]!;
    const hasBegin = PEM_BEGIN_RE.test(line);
    const hasEnd = PEM_END_RE.test(line);
    if (hasBegin && hasEnd) inPem = false;
    else if (hasBegin) inPem = true;
    else if (hasEnd) inPem = false;
  }
  return inPem;
}

function rangeOverlapsInlinePemBody(line: string, start: number, end: number): boolean {
  if (!PEM_BEGIN_RE.test(line) || !PEM_END_RE.test(line)) return false;
  SINGLE_LINE_PEM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SINGLE_LINE_PEM_RE.exec(line)) !== null) {
    const bodyStart = match.index + match[1]!.length;
    const bodyEnd = bodyStart + match[2]!.length;
    if (start < bodyEnd && end > bodyStart) return true;
  }
  return false;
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
        if (rangeOverlapsInlinePemBody(rawLine, lineMatchStart, lineMatchEnd)) return true;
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
      return inPem ? `-${maskBodyLine(body)}` : `-${maskInlinePem(body)}`;
    }
    if (prefix === "+") {
      const inPem = newPemFlags[newLine] === true;
      newLine++;
      return inPem ? `+${maskBodyLine(body)}` : `+${maskInlinePem(body)}`;
    }
    if (prefix === " ") {
      const inPem = oldPemFlags[oldLine] === true || newPemFlags[newLine] === true;
      oldLine++;
      newLine++;
      return inPem ? ` ${maskBodyLine(body)}` : ` ${maskInlinePem(body)}`;
    }
    return line;
  });
}

function scrubSingleLine(body: string, scrub: (text: string) => string): string {
  const inlineMasked = PEM_BEGIN_RE.test(body) && PEM_END_RE.test(body) ? maskInlinePem(body) : body;
  const scrubbed = scrub(inlineMasked);
  return scrubbed.includes("\n") ? scrubbed.replaceAll("\n", " ") : scrubbed;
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
    const hasBegin = PEM_BEGIN_RE.test(body);
    const hasEnd = PEM_END_RE.test(body);

    if (prefix === "-") {
      if (oldRemaining > 0) oldRemaining--;
      if (hasBegin && hasEnd) {
        inOldPem = false;
        out.push(`-${scrubSingleLine(body, scrub)}`);
      } else if (hasBegin) {
        inOldPem = true;
        out.push(`-${scrubSingleLine(body, scrub)}`);
      } else if (hasEnd) {
        inOldPem = false;
        out.push(`-${scrubSingleLine(body, scrub)}`);
      } else if (inOldPem) {
        out.push(`-${maskBodyLine(body)}`);
      } else {
        out.push(`-${scrubSingleLine(body, scrub)}`);
      }
      continue;
    }

    if (prefix === "+") {
      if (newRemaining > 0) newRemaining--;
      if (hasBegin && hasEnd) {
        inNewPem = false;
        out.push(`+${scrubSingleLine(body, scrub)}`);
      } else if (hasBegin) {
        inNewPem = true;
        out.push(`+${scrubSingleLine(body, scrub)}`);
      } else if (hasEnd) {
        inNewPem = false;
        out.push(`+${scrubSingleLine(body, scrub)}`);
      } else if (inNewPem) {
        out.push(`+${maskBodyLine(body)}`);
      } else {
        out.push(`+${scrubSingleLine(body, scrub)}`);
      }
      continue;
    }

    if (prefix === " " || line === "") {
      if (oldRemaining > 0) oldRemaining--;
      if (newRemaining > 0) newRemaining--;
      const text = line === "" ? "" : body;
      if (hasBegin && hasEnd) {
        inOldPem = false;
        inNewPem = false;
        out.push(line === "" ? "" : ` ${scrubSingleLine(text, scrub)}`);
      } else if (hasBegin) {
        inOldPem = true;
        inNewPem = true;
        out.push(` ${scrubSingleLine(text, scrub)}`);
      } else if (hasEnd) {
        inOldPem = false;
        inNewPem = false;
        out.push(` ${scrubSingleLine(text, scrub)}`);
      } else if (inOldPem || inNewPem) {
        out.push(line === "" ? "" : ` ${maskBodyLine(text)}`);
      } else {
        out.push(line === "" ? "" : ` ${scrubSingleLine(text, scrub)}`);
      }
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
