import type { WireToolDiff } from "../../../shared/wire.ts";
import { HELD_SECRET_MASK, mask } from "../../redact.ts";

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_BEGIN_GLOBAL_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_MARKER_RE = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const REDACTION_MARKER_RE = /^«redacted \d+ chars»$/;
const INLINE_PEM_BLOCK_RE =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)\n(«redacted \d+ chars»)\n(-----END [A-Z ]*PRIVATE KEY-----)/g;
const HUNK_HEADER_RE = /^(@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)(.*)$/;
const MAX_ALIGN_CELLS = 200_000;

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
      if (trimmed) {
        const lead = segment.match(/^[\r\n]+/)?.[0] ?? (pos === 0 ? "" : " ");
        const trail = segment.match(/[\r\n]+$/)?.[0] ?? " ";
        out += `${lead}${mask(trimmed)}${trail}`;
      } else {
        out += segment;
      }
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
    if (trimmed) {
      const lead = tail.match(/^[\r\n]+/)?.[0] ?? " ";
      out += `${lead}${mask(trimmed)}`;
    } else {
      out += tail;
    }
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

type HunkEntry =
  | { readonly kind: "meta"; readonly text: string }
  | {
      readonly kind: "del";
      readonly maskedText: string;
      readonly maskedFullLine: boolean;
      readonly inPemAfter: boolean;
    }
  | {
      readonly kind: "add";
      readonly maskedText: string;
      readonly maskedFullLine: boolean;
      readonly inPemAfter: boolean;
    }
  | {
      readonly kind: "ctx";
      readonly rawEmpty: boolean;
      readonly maskedText: string;
      readonly maskedFullLine: boolean;
      readonly inOldPemAfter: boolean;
      readonly inNewPemAfter: boolean;
    };

interface SideSlot {
  readonly text: string;
  readonly maskedFullLine: boolean;
  readonly inPemAfter: boolean;
}

function normalizeInlinePemBreaks(text: string): string {
  return text.includes("PRIVATE KEY-----\n«redacted ")
    ? text.replace(INLINE_PEM_BLOCK_RE, "$1 $2 $3")
    : text;
}

function monotonicLcs(
  longer: readonly string[],
  longerStart: number,
  longerLen: number,
  shorter: readonly string[],
  shorterStart: number,
  shorterLen: number,
): Array<readonly [number, number]> | undefined {
  const band = longerLen - shorterLen;
  const cols = band + 1;
  if ((shorterLen + 1) * cols > MAX_ALIGN_CELLS) return undefined;

  const dp = new Int32Array((shorterLen + 1) * cols);
  for (let j = shorterLen - 1; j >= 0; j--) {
    const sLine = shorter[shorterStart + j]!;
    const row = j * cols;
    const nextRow = (j + 1) * cols;
    for (let k = band; k >= 0; k--) {
      const lLine = longer[longerStart + j + k]!;
      let best = dp[nextRow + k]! + (lLine === sLine ? 1 : 0);
      if (k < band) {
        const skip = dp[row + k + 1]!;
        if (skip > best) best = skip;
      }
      dp[row + k] = best;
    }
  }

  const anchors: Array<readonly [number, number]> = [];
  let j = 0;
  let k = 0;
  while (j < shorterLen) {
    const i = j + k;
    const row = j * cols;
    const cur = dp[row + k]!;
    if (longer[longerStart + i] === shorter[shorterStart + j] && cur === dp[(j + 1) * cols + k]! + 1) {
      anchors.push([i, j]);
      j++;
    } else if (k < band && cur === dp[row + k + 1]!) {
      k++;
    } else {
      j++;
    }
  }
  return anchors;
}

function alignScrubbedLines(origLines: readonly string[], scrubbedLines: readonly string[]): string[] {
  const origLen = origLines.length;
  const scrubLen = scrubbedLines.length;

  let prefix = 0;
  while (prefix < origLen && prefix < scrubLen && origLines[prefix] === scrubbedLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < origLen - prefix &&
    suffix < scrubLen - prefix &&
    origLines[origLen - 1 - suffix] === scrubbedLines[scrubLen - 1 - suffix]
  ) {
    suffix++;
  }

  const n = origLen - prefix - suffix;
  const m = scrubLen - prefix - suffix;
  const result = origLines.slice();

  if (n === 0) {
    if (m > 0) {
      const extra = scrubbedLines.slice(prefix, prefix + m).join(" ");
      if (prefix > 0) {
        result[prefix - 1] = `${result[prefix - 1]} ${extra}`;
      } else {
        result[0] = `${extra} ${result[0]}`;
      }
    }
    return result;
  }

  if (m === 0) {
    for (let i = 0; i < n; i++) result[prefix + i] = HELD_SECRET_MASK;
    return result;
  }

  if (n === m) {
    for (let i = 0; i < n; i++) result[prefix + i] = scrubbedLines[prefix + i]!;
    return result;
  }

  const anchors: Array<readonly [number, number]> =
    n > m
      ? (monotonicLcs(origLines, prefix, n, scrubbedLines, prefix, m) ?? [])
      : (monotonicLcs(scrubbedLines, prefix, m, origLines, prefix, n)?.map(([sj, oi]) => [oi, sj] as const) ?? []);

  let prevO = 0;
  let prevS = 0;
  const applySegment = (endO: number, endS: number): void => {
    const oSpan = endO - prevO;
    const sSpan = endS - prevS;
    if (oSpan > 0) {
      if (sSpan === 0) {
        for (let t = 0; t < oSpan; t++) result[prefix + prevO + t] = HELD_SECRET_MASK;
      } else if (sSpan <= oSpan) {
        for (let t = 0; t < sSpan; t++) result[prefix + prevO + t] = scrubbedLines[prefix + prevS + t]!;
        for (let t = sSpan; t < oSpan; t++) result[prefix + prevO + t] = HELD_SECRET_MASK;
      } else {
        for (let t = 0; t < oSpan - 1; t++) result[prefix + prevO + t] = scrubbedLines[prefix + prevS + t]!;
        result[prefix + endO - 1] = scrubbedLines.slice(prefix + prevS + oSpan - 1, prefix + endS).join(" ");
      }
    } else if (sSpan > 0) {
      const extra = scrubbedLines.slice(prefix + prevS, prefix + endS).join(" ");
      const target = prefix + prevO > 0 ? prefix + prevO - 1 : 0;
      result[target] = prefix + prevO > 0 ? `${result[target]} ${extra}` : `${extra} ${result[target]}`;
    }
  };

  for (const [oi, sj] of anchors) {
    applySegment(oi, sj);
    prevO = oi + 1;
    prevS = sj + 1;
  }
  applySegment(n, m);
  return result;
}

function scrubChunkLines(origLines: readonly string[], scrub: (text: string) => string): readonly string[] {
  if (origLines.length === 1) return [scrubText(origLines[0]!, scrub)];
  const origText = origLines.join("\n");
  const scrubbedRaw = scrub(origText);
  if (scrubbedRaw === origText) return origLines;
  const scrubbedText = normalizeInlinePemBreaks(scrubbedRaw);
  if (scrubbedText === origText) return origLines;
  return alignScrubbedLines(origLines, scrubbedText.split("\n"));
}

function closeDanglingPemBegins(
  slots: readonly SideSlot[],
  out: string[],
  initialInPem = false,
): void {
  let scrubbedInPem = initialInPem;
  const openBeginLines: number[] = [];
  for (let i = 0; i < slots.length; i++) {
    const line = out[i]!;
    if (line.includes("PRIVATE KEY-----")) {
      PEM_MARKER_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PEM_MARKER_RE.exec(line)) !== null) {
        if (match[0].startsWith("-----BEGIN ")) {
          scrubbedInPem = true;
          if (openBeginLines[openBeginLines.length - 1] !== i) openBeginLines.push(i);
        } else {
          scrubbedInPem = false;
          openBeginLines.length = 0;
        }
      }
    }
    if (!slots[i]!.inPemAfter && scrubbedInPem) {
      for (const beginIdx of openBeginLines) {
        out[beginIdx] = out[beginIdx]!.replace(PEM_BEGIN_GLOBAL_RE, HELD_SECRET_MASK);
      }
      openBeginLines.length = 0;
      scrubbedInPem = false;
    }
  }
}

function scrubSideSlots(
  slots: readonly SideSlot[],
  scrub: (text: string) => string,
  initialInPem = false,
): string[] {
  const out = slots.map((slot) => slot.text);
  const chunkIndices: number[] = [];
  const chunkLines: string[] = [];

  const flushChunk = (): void => {
    if (chunkIndices.length === 0) return;
    const scrubbed = scrubChunkLines(chunkLines, scrub);
    for (let k = 0; k < chunkIndices.length; k++) {
      out[chunkIndices[k]!] = scrubbed[k]!;
    }
    chunkIndices.length = 0;
    chunkLines.length = 0;
  };

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (slot.maskedFullLine) {
      flushChunk();
      continue;
    }
    chunkIndices.push(i);
    chunkLines.push(slot.text);
    // Split after any line leaving PEM open so `scrub`'s built-in block redactor cannot collapse already-masked body lines.
    if (slot.inPemAfter) flushChunk();
  }
  flushChunk();
  closeDanglingPemBegins(slots, out, initialInPem);
  return out;
}

/** Scrubs a complete source text into 1-based redacted lines so multiline credentials spanning outside hunks stay masked. */
export function scrubSourceTextLines(
  text: string,
  scrub: (text: string) => string,
  initialInPem = false,
): readonly string[] {
  if (text === "") return [""];
  const rawLines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const slots: SideSlot[] = [];
  let inPem = initialInPem;
  for (const line of rawLines) {
    const masked = maskPemLine(line, inPem);
    inPem = masked.inPem;
    slots.push({
      text: masked.text,
      maskedFullLine: masked.maskedFullLine,
      inPemAfter: inPem,
    });
  }
  const out = scrubSideSlots(slots, scrub, initialInPem);
  if (text.includes("PRIVATE KEY-----")) {
    const joinedRaw = rawLines.join("\n");
    const scrubbedRaw = scrub(joinedRaw);
    if (scrubbedRaw !== joinedRaw) {
      const rawAligned = alignScrubbedLines(rawLines, scrubbedRaw.split("\n"));
      let mergedAny = false;
      for (let i = 0; i < slots.length; i++) {
        if (slots[i]!.maskedFullLine) continue;
        const aligned = rawAligned[i]!;
        if (aligned === rawLines[i]) continue;
        const lineInPem = i > 0 ? slots[i - 1]!.inPemAfter : initialInPem;
        if (lineInPem && REDACTION_MARKER_RE.test(aligned)) continue;
        const safeAligned = maskPemLine(aligned, lineInPem).text;
        if (out[i] === slots[i]!.text) {
          out[i] = safeAligned;
          mergedAny = true;
        } else if (out[i] !== safeAligned) {
          out[i] = HELD_SECRET_MASK;
          mergedAny = true;
        }
      }
      if (mergedAny) closeDanglingPemBegins(slots, out, initialInPem);
    }
  }
  return ["", ...out];
}

/** Applies full-source redacted 1-based lines onto a diff hunk while preserving diff prefixes and exact hunk counts. */
export function maskHunkSourceLines(
  hunk: { oldStart: number; newStart: number; lines: readonly string[] },
  oldScrubbedLines: readonly string[],
  newScrubbedLines: readonly string[],
): string[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map((line) => {
    if (line.startsWith("\\")) return line;
    const prefix = line[0];
    const body = line.slice(1);
    if (prefix === "-") {
      const text = oldScrubbedLines[oldLine] ?? maskPemLine(body, false).text;
      oldLine++;
      return `-${text}`;
    }
    if (prefix === "+") {
      const text = newScrubbedLines[newLine] ?? maskPemLine(body, false).text;
      newLine++;
      return `+${text}`;
    }
    if (prefix === " ") {
      const oldText = oldScrubbedLines[oldLine] ?? maskPemLine(body, false).text;
      const newText = newScrubbedLines[newLine] ?? maskPemLine(body, false).text;
      oldLine++;
      newLine++;
      let merged: string;
      if (oldText === newText) {
        merged = oldText;
      } else if (oldText === body) {
        merged = newText;
      } else if (newText === body) {
        merged = oldText;
      } else {
        merged = HELD_SECRET_MASK;
      }
      return ` ${merged}`;
    }
    return line;
  });
}

function flushHunk(entries: readonly HunkEntry[], scrub: (text: string) => string, out: string[]): void {
  if (entries.length === 0) return;
  const oldSlots: SideSlot[] = [];
  const newSlots: SideSlot[] = [];
  for (const entry of entries) {
    if (entry.kind === "del") {
      oldSlots.push({ text: entry.maskedText, maskedFullLine: entry.maskedFullLine, inPemAfter: entry.inPemAfter });
    } else if (entry.kind === "add") {
      newSlots.push({ text: entry.maskedText, maskedFullLine: entry.maskedFullLine, inPemAfter: entry.inPemAfter });
    } else if (entry.kind === "ctx") {
      oldSlots.push({
        text: entry.maskedText,
        maskedFullLine: entry.maskedFullLine,
        inPemAfter: entry.inOldPemAfter,
      });
      newSlots.push({
        text: entry.maskedText,
        maskedFullLine: entry.maskedFullLine,
        inPemAfter: entry.inNewPemAfter,
      });
    }
  }

  const oldScrubbed = scrubSideSlots(oldSlots, scrub);
  const newScrubbed = scrubSideSlots(newSlots, scrub);

  let oldCursor = 0;
  let newCursor = 0;
  for (const entry of entries) {
    if (entry.kind === "meta") {
      out.push(entry.text);
      continue;
    }
    if (entry.kind === "del") {
      out.push(`-${oldScrubbed[oldCursor++]!}`);
      continue;
    }
    if (entry.kind === "add") {
      out.push(`+${newScrubbed[newCursor++]!}`);
      continue;
    }
    const oldText = oldScrubbed[oldCursor++]!;
    const newText = newScrubbed[newCursor++]!;
    let merged: string;
    if (oldText === newText) {
      merged = oldText;
    } else if (oldText === entry.maskedText) {
      merged = newText;
    } else if (newText === entry.maskedText) {
      merged = oldText;
    } else {
      merged = HELD_SECRET_MASK;
    }
    out.push(entry.rawEmpty && merged === "" ? "" : ` ${merged}`);
  }
}

/** Prefix-preserving, idempotent unified-diff redactor: masks secrets and multi-line PEM blocks without altering hunk counts. */
export function redactDiffPatch(patch: string, scrub: (text: string) => string): string {
  if (!patch) return patch;
  const lines = patch.split("\n");
  const out: string[] = [];
  const hunkEntries: HunkEntry[] = [];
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
      hunkEntries.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      hunkEntries.push({ kind: "meta", text: `\\${scrubSingleLine(line.slice(1), scrub)}` });
      continue;
    }

    const prefix = line[0];
    const body = line.slice(1);

    if (prefix === "-") {
      if (oldRemaining > 0) oldRemaining--;
      const masked = maskPemLine(body, inOldPem);
      inOldPem = masked.inPem;
      hunkEntries.push({
        kind: "del",
        maskedText: masked.text,
        maskedFullLine: masked.maskedFullLine,
        inPemAfter: inOldPem,
      });
    } else if (prefix === "+") {
      if (newRemaining > 0) newRemaining--;
      const masked = maskPemLine(body, inNewPem);
      inNewPem = masked.inPem;
      hunkEntries.push({
        kind: "add",
        maskedText: masked.text,
        maskedFullLine: masked.maskedFullLine,
        inPemAfter: inNewPem,
      });
    } else if (prefix === " " || line === "") {
      if (oldRemaining > 0) oldRemaining--;
      if (newRemaining > 0) newRemaining--;
      if (line === "") {
        hunkEntries.push({
          kind: "ctx",
          rawEmpty: true,
          maskedText: "",
          maskedFullLine: inOldPem || inNewPem,
          inOldPemAfter: inOldPem,
          inNewPemAfter: inNewPem,
        });
      } else {
        const masked = maskPemLine(body, inOldPem || inNewPem);
        if (masked.hasMarker) {
          inOldPem = masked.inPem;
          inNewPem = masked.inPem;
        }
        hunkEntries.push({
          kind: "ctx",
          rawEmpty: false,
          maskedText: masked.text,
          maskedFullLine: masked.maskedFullLine,
          inOldPemAfter: inOldPem,
          inNewPemAfter: inNewPem,
        });
      }
    } else {
      hunkEntries.push({ kind: "meta", text: scrubSingleLine(line, scrub) });
    }

    if (oldRemaining === 0 && newRemaining === 0) {
      flushHunk(hunkEntries, scrub, out);
      hunkEntries.length = 0;
    }
  }

  if (hunkEntries.length > 0) flushHunk(hunkEntries, scrub, out);
  return out.join("\n");
}

export function sanitizeSingleLinePath(path: string): string {
  return path.replace(/[\r\n]+/gu, " ");
}

function trimIncompleteRedactedMarker(prefix: string, suffix: string): readonly [string, string] {
  let p = prefix;
  const openIdx = p.lastIndexOf("«");
  if (openIdx !== -1 && p.indexOf("»", openIdx) === -1) {
    p = p.slice(0, openIdx);
  }
  let s = suffix;
  const closeIdx = s.indexOf("»");
  if (closeIdx !== -1 && (s.indexOf("«") === -1 || closeIdx < s.indexOf("«"))) {
    s = s.slice(closeIdx + 1);
  }
  return [p, s];
}

function dropDanglingPemBegin(prefix: string): string {
  if (!prefix.includes("PRIVATE KEY-----")) return prefix;
  PEM_MARKER_RE.lastIndex = 0;
  let inPem = false;
  let firstOpenBegin = -1;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(prefix)) !== null) {
    if (match[0].startsWith("-----BEGIN ")) {
      if (!inPem) firstOpenBegin = match.index;
      inPem = true;
    } else {
      inPem = false;
      firstOpenBegin = -1;
    }
  }
  return inPem && firstOpenBegin !== -1 ? prefix.slice(0, firstOpenBegin) : prefix;
}

/** Masks both PEM bodies and held values (including overlaps across PEM markers and bodies) before flattening line breaks. */
export function redactSingleLinePath(path: string, scrub: (text: string) => string): string {
  const scrubRaw = scrub(path);
  if (!path.includes("PRIVATE KEY-----")) {
    return sanitizeSingleLinePath(scrubRaw);
  }
  const pemFirst = scrub(maskPemLine(path, false).text);
  const scrubFirst = maskPemLine(scrubRaw, false).text;
  if (pemFirst === scrubFirst) {
    return sanitizeSingleLinePath(pemFirst);
  }
  let prefixLen = 0;
  const minLen = Math.min(pemFirst.length, scrubFirst.length);
  while (prefixLen < minLen && pemFirst.charCodeAt(prefixLen) === scrubFirst.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    pemFirst.charCodeAt(pemFirst.length - 1 - suffixLen) === scrubFirst.charCodeAt(scrubFirst.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  const [cleanPrefix, cleanSuffix] = trimIncompleteRedactedMarker(
    pemFirst.slice(0, prefixLen),
    suffixLen > 0 ? pemFirst.slice(pemFirst.length - suffixLen) : "",
  );
  const safePrefix = dropDanglingPemBegin(cleanPrefix);
  return sanitizeSingleLinePath(`${safePrefix}${HELD_SECRET_MASK}${cleanSuffix}`);
}

/** Redacts both path and unified patch of a `WireToolDiff` while keeping diff structure idempotent. */
export function redactWireToolDiff(diff: WireToolDiff, scrub: (text: string) => string): WireToolDiff {
  return {
    ...diff,
    path: redactSingleLinePath(diff.path, scrub),
    patch: redactDiffPatch(diff.patch, scrub),
  };
}
