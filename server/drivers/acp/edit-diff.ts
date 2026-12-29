// Pre-edit file snapshotting, chunk placement, and unified patch generation
// adapt T3 Code's AntigravityEditLocation.ts, AntigravityProtocol.ts,
// AntigravityClientFiles.ts, and ACP diff handling (pingdotgg/t3code@6764796ffcc),
// Copyright 2026 T3 Tools Inc., used under the MIT License (third_party/t3-code/LICENSE).
import type { WireToolDiff } from "../../../shared/wire.ts";
import { redactSecretsInText } from "../../redact.ts";
import {
  normalizeDisplayPath,
  PRE_EDIT_FILE_LIMIT,
  readPreEditWorkspaceFile,
} from "./edit-diff-fs.ts";
import {
  createFilePemIndex,
  type FilePemIndex,
  maskHunkSourceLines,
  redactDiffPatch,
  redactSingleLinePath,
  scrubSourceTextLines,
} from "./edit-diff-redact.ts";
import type { ToolCallFields } from "./tool-call-details.ts";

export { PRE_EDIT_FILE_LIMIT, readPreEditWorkspaceFile } from "./edit-diff-fs.ts";
export const EDIT_TEXT_BUDGET = 256 * 1024;
export const EDIT_DIFF_BUDGET = 1_000;
export const EDIT_PLACEMENT_WORK_BUDGET = 8 * PRE_EDIT_FILE_LIMIT;
export const TOOL_DIFF_MAX_CHARS = 8_000;
export const TOOL_DIFF_MAX_LINES = 200;
export const TOOL_DIFF_MAX_FILES = 5;

const DIFF_CONTEXT_LINES = 3;
const TRUNCATED_INPUT_PREFIX = "[Earlier output truncated]\n\n";

const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const WHOLE_FILE_TOOL_NAMES = new Set(["write_file", "write_to_file"]);

const PATH_KEYS = [
  "TargetFile",
  "target_file",
  "AbsolutePath",
  "absolute_path",
  "Path",
  "path",
  "file_path",
  "filePath",
] as const;

const OLD_TEXT_KEYS = [
  "TargetContent",
  "target_content",
  "Target",
  "old_string",
  "old_str",
  "oldText",
] as const;

const NEW_TEXT_KEYS = [
  "ReplacementContent",
  "replacement_content",
  "Replacement",
  "CodeContent",
  "code_content",
  "Content",
  "content",
  "new_string",
  "new_str",
  "newText",
] as const;

const WHOLE_FILE_TEXT_KEYS = ["CodeContent", "code_content", "Content", "content"] as const;

interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

interface ReplacementChunk {
  oldText: string;
  newText: string;
  startLine?: number;
  endLine?: number;
}

interface AcpDiffContentEntry {
  path: string;
  oldText?: string;
  newText: string;
  isNew: boolean;
}

const OMITTED = Symbol("EditDiffOmitted");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeToolName(title: unknown): string {
  if (typeof title !== "string") return "";
  const cleaned = title
    .trim()
    .replace(/^(?:running|run|allow)\s+/iu, "")
    .replace(/[?.…]+$/u, "")
    .trim();
  const token = cleaned.split(/\s+/u)[0] ?? "";
  return token.replace(/^mcp__.+?__(?=.)/u, "").toLowerCase();
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function firstStringKey(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function firstNonEmptyStringKey(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstLineKey(record: Record<string, unknown>, pascal: string, snake: string): number | undefined {
  if (record[pascal] != null) return positiveInt(record[pascal]);
  return positiveInt(record[snake]);
}

function hasTruncatedText(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (typeof value === "string") return value.startsWith(TRUNCATED_INPUT_PREFIX);
  if (Array.isArray(value)) return value.some((item) => hasTruncatedText(item, depth + 1));
  if (isPlainObject(value)) return Object.values(value).some((item) => hasTruncatedText(item, depth + 1));
  return false;
}

function normalizeEol(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function splitTokens(text: string): string[] {
  if (text === "") return [];
  const tokens: string[] = [];
  let start = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", start)) {
    tokens.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) tokens.push(text.slice(start));
  return tokens;
}

type EditOp = { type: "equal" | "delete" | "insert"; text: string };

/** Bounded Myers O(ND) line diff; returns undefined when edit distance exceeds `maxEditDistance`. */
export function myersDiffLines(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEditDistance: number,
): EditOp[] | undefined {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  const n = a.length;
  const m = b.length;

  const result: EditOp[] = [];
  for (let i = 0; i < prefix; i++) result.push({ type: "equal", text: oldLines[i]! });

  if (n === 0 && m === 0) {
    for (let i = oldLines.length - suffix; i < oldLines.length; i++) result.push({ type: "equal", text: oldLines[i]! });
    return result;
  }

  if (n === 0 || m === 0) {
    const dist = n + m;
    if (dist > maxEditDistance) return undefined;
    for (let i = 0; i < n; i++) result.push({ type: "delete", text: a[i]! });
    for (let j = 0; j < m; j++) result.push({ type: "insert", text: b[j]! });
    for (let i = oldLines.length - suffix; i < oldLines.length; i++) result.push({ type: "equal", text: oldLines[i]! });
    return result;
  }

  const maxD = Math.min(maxEditDistance, n + m);
  if (maxD <= 0 || Math.abs(n - m) > maxD) return undefined;

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (foundD !== -1) break;
  }

  if (foundD === -1) return undefined;

  const mid: EditOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1]!;
    const prevOffset = d - 1;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prev[k - 1 + prevOffset]! < prev[k + 1 + prevOffset]!)
        ? k + 1
        : k - 1;
    const prevX = prev[prevK + prevOffset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      mid.push({ type: "equal", text: a[x - 1]! });
      x--;
      y--;
    }
    if (x > prevX) {
      mid.push({ type: "delete", text: a[x - 1]! });
      x--;
    } else if (y > prevY) {
      mid.push({ type: "insert", text: b[y - 1]! });
      y--;
    }
  }
  while (x > 0 && y > 0) {
    mid.push({ type: "equal", text: a[x - 1]! });
    x--;
    y--;
  }
  mid.reverse();

  for (const op of mid) result.push(op);
  for (let i = oldLines.length - suffix; i < oldLines.length; i++) result.push({ type: "equal", text: oldLines[i]! });
  return result;
}

function formatHunkLine(prefix: " " | "-" | "+", token: string, out: string[]): void {
  if (token.endsWith("\n")) {
    out.push(`${prefix}${token.slice(0, -1)}`);
  } else {
    out.push(`${prefix}${token}`);
    out.push("\\ No newline at end of file");
  }
}

function buildHunks(ops: readonly EditOp[], context = DIFF_CONTEXT_LINES): DiffHunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== "equal") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const oldAt = new Int32Array(ops.length + 1);
  const newAt = new Int32Array(ops.length + 1);
  let oldLine = 1;
  let newLine = 1;
  for (let i = 0; i < ops.length; i++) {
    oldAt[i] = oldLine;
    newAt[i] = newLine;
    const type = ops[i]!.type;
    if (type !== "insert") oldLine++;
    if (type !== "delete") newLine++;
  }
  oldAt[ops.length] = oldLine;
  newAt[ops.length] = newLine;

  const spans: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const last = spans[spans.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      spans.push({ start, end });
    }
  }

  return spans.map(({ start, end }) => {
    const lines: string[] = [];
    let oldLines = 0;
    let newLines = 0;
    let i = start;
    while (i <= end) {
      const op = ops[i]!;
      if (op.type === "equal") {
        formatHunkLine(" ", op.text, lines);
        oldLines++;
        newLines++;
        i++;
        continue;
      }
      const deletes: string[] = [];
      const inserts: string[] = [];
      while (i <= end && ops[i]!.type !== "equal") {
        if (ops[i]!.type === "delete") {
          deletes.push(ops[i]!.text);
          oldLines++;
        } else {
          inserts.push(ops[i]!.text);
          newLines++;
        }
        i++;
      }
      for (const del of deletes) formatHunkLine("-", del, lines);
      for (const ins of inserts) formatHunkLine("+", ins, lines);
    }
    const oldStart = oldLines === 0 ? Math.max(0, oldAt[start]! - 1) : oldAt[start]!;
    const newStart = newLines === 0 ? Math.max(0, newAt[start]! - 1) : newAt[start]!;
    return { oldStart, oldLines, newStart, newLines, lines };
  });
}

function diffTextHunks(oldText: string, newText: string, maxEditDistance: number): DiffHunk[] | undefined {
  const oldTokens = splitTokens(oldText);
  const newTokens = splitTokens(newText);
  const ops = myersDiffLines(oldTokens, newTokens, maxEditDistance);
  if (!ops) return undefined;
  return buildHunks(ops);
}

function newFileHunks(newText: string): DiffHunk[] {
  const tokens = splitTokens(normalizeEol(newText));
  if (tokens.length === 0) return [];
  const lines: string[] = [];
  for (const token of tokens) formatHunkLine("+", token, lines);
  return [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: tokens.length, lines }];
}

function snippetHunks(oldText: string, newText: string, maxEditDistance: number): DiffHunk[] | undefined {
  const before = normalizeEol(oldText);
  const after = normalizeEol(newText);
  const eol = before.endsWith("\n") ? "" : "\n";
  return diffTextHunks(before + eol, after + eol, maxEditDistance);
}

function changedLineCount(hunks: readonly DiffHunk[]): number {
  let total = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+") || line.startsWith("-")) total++;
    }
  }
  return total;
}

function formatHunkHeader(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

function formatFilePatch(hunks: readonly DiffHunk[], header?: { oldPath: string; newPath: string }): string {
  if (hunks.length === 0) return "";
  const out: string[] = [];
  if (header) {
    out.push(`--- ${redactSingleLinePath(header.oldPath, redactSecretsInText)}`);
    out.push(`+++ ${redactSingleLinePath(header.newPath, redactSecretsInText)}`);
  }
  for (const hunk of hunks) {
    out.push(formatHunkHeader(hunk));
    for (const line of hunk.lines) out.push(line);
  }
  return out.join("\n");
}

interface PlacementWindow {
  readonly searchStart: number;
  readonly searchLimit: number;
  readonly sliceEnd: number;
}

function buildLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let pos = text.indexOf("\n"); pos !== -1; pos = text.indexOf("\n", pos + 1)) {
    if (pos + 1 < text.length) starts.push(pos + 1);
  }
  return starts;
}

function lineNumberAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function placementWindow(
  text: string,
  lineStarts: readonly number[],
  snippet: string,
  from = 1,
  to = Number.POSITIVE_INFINITY,
): PlacementWindow | undefined {
  if (text === "" || snippet === "") return undefined;
  const lineCount = lineStarts.length;
  const minLine = Math.max(1, from);
  const maxLine = Math.min(lineCount, to);
  if (minLine > maxLine) return undefined;
  const searchStart = lineStarts[minLine - 1]!;
  const searchLimit = maxLine < lineCount ? lineStarts[maxLine]! : text.length;
  return { searchStart, searchLimit, sliceEnd: Math.min(text.length, searchLimit + snippet.length - 1) };
}

function locateUniqueMatch(
  text: string,
  lineStarts: readonly number[],
  snippet: string,
  win: PlacementWindow,
): { readonly line: number; readonly offset: number } | undefined {
  const haystack = win.searchStart === 0 && win.sliceEnd === text.length ? text : text.slice(win.searchStart, win.sliceEnd);
  let found: { readonly line: number; readonly offset: number; readonly whole: boolean } | undefined;
  for (let local = haystack.indexOf(snippet); local !== -1; local = haystack.indexOf(snippet, local + 1)) {
    const index = win.searchStart + local;
    if (index >= win.searchLimit) break;
    if (found !== undefined) return undefined;
    const line = lineNumberAtOffset(lineStarts, index);
    const lineStart = lineStarts[line - 1]!;
    const end = index + snippet.length;
    const whole = index === lineStart && (end === text.length || snippet.endsWith("\n") || text[end] === "\n");
    found = { line, offset: lineStart, whole };
  }
  return found?.whole === true ? { line: found.line, offset: found.offset } : undefined;
}

/** Finds the single 1-based line where `snippet` matches on whole-line boundaries within `[from, to]`. */
export function uniqueStartLine(
  text: string | undefined,
  snippet: string,
  from = 1,
  to = Number.POSITIVE_INFINITY,
): number | undefined {
  if (text === undefined || snippet === "") return undefined;
  const lineStarts = buildLineStarts(text);
  const win = placementWindow(text, lineStarts, snippet, from, to);
  return win ? locateUniqueMatch(text, lineStarts, snippet, win)?.line : undefined;
}

function extractAcpDiffEntries(content: unknown): { entries: AcpDiffContentEntry[]; truncatedByFiles: boolean } {
  if (!Array.isArray(content)) return { entries: [], truncatedByFiles: false };
  const entries: AcpDiffContentEntry[] = [];
  let truncatedByFiles = false;
  for (const part of content) {
    if (!isPlainObject(part) || part.type !== "diff") continue;
    if (typeof part.path !== "string" || !part.path.trim() || typeof part.newText !== "string") continue;
    const isNew = part.oldText === null || part.oldText === undefined;
    if (!isNew && typeof part.oldText !== "string") continue;
    if (entries.length >= TOOL_DIFF_MAX_FILES) {
      truncatedByFiles = true;
      break;
    }
    entries.push({
      path: part.path.trim(),
      ...(isNew ? {} : { oldText: part.oldText as string }),
      newText: part.newText,
      isNew,
    });
  }
  return { entries, truncatedByFiles };
}

function firstLocation(locations: unknown): { path?: string; line?: number } {
  if (!Array.isArray(locations)) return {};
  for (const loc of locations) {
    if (!isPlainObject(loc)) continue;
    const path = typeof loc.path === "string" && loc.path.trim() ? loc.path.trim() : undefined;
    const line = positiveInt(loc.line);
    if (path !== undefined || line !== undefined) return { path, line };
  }
  return {};
}

function extractReplacementChunks(rawInput: unknown, announcedLine: number | undefined): ReplacementChunk[] | undefined {
  if (!isPlainObject(rawInput)) return undefined;
  const rawChunks =
    rawInput.ReplacementChunks != null
      ? rawInput.ReplacementChunks
      : rawInput.replacement_chunks;
  if (Array.isArray(rawChunks)) {
    if (rawChunks.length === 0) return undefined;
    const parsed: ReplacementChunk[] = [];
    for (const item of rawChunks) {
      if (!isPlainObject(item)) return undefined;
      const oldText = firstStringKey(item, OLD_TEXT_KEYS);
      const newText = firstStringKey(item, NEW_TEXT_KEYS);
      if (oldText === undefined || newText === undefined) return undefined;
      parsed.push({
        oldText,
        newText,
        startLine: firstLineKey(item, "StartLine", "start_line"),
        endLine: firstLineKey(item, "EndLine", "end_line"),
      });
    }
    return parsed;
  }
  const oldText = firstStringKey(rawInput, OLD_TEXT_KEYS);
  const newText = firstStringKey(rawInput, NEW_TEXT_KEYS);
  if (oldText === undefined || newText === undefined) return undefined;
  return [
    {
      oldText,
      newText,
      startLine: firstLineKey(rawInput, "StartLine", "start_line") ?? announcedLine,
      endLine: firstLineKey(rawInput, "EndLine", "end_line"),
    },
  ];
}

function extractWholeFileWrite(rawInput: unknown, toolName: string): string | undefined {
  if (!isPlainObject(rawInput)) return undefined;
  if (firstStringKey(rawInput, OLD_TEXT_KEYS) !== undefined) return undefined;
  if (rawInput.ReplacementChunks !== undefined || rawInput.replacement_chunks !== undefined) return undefined;
  if (WHOLE_FILE_TOOL_NAMES.has(toolName)) {
    return firstStringKey(rawInput, NEW_TEXT_KEYS);
  }
  return firstStringKey(rawInput, WHOLE_FILE_TEXT_KEYS);
}

const HUNK_COUNT_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function countPatchChanges(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const line of patch.split("\n")) {
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith("+")) {
        added++;
        if (newRemaining > 0) newRemaining--;
      } else if (line.startsWith("-")) {
        removed++;
        if (oldRemaining > 0) oldRemaining--;
      } else if (line.startsWith(" ") || line === "") {
        if (oldRemaining > 0) oldRemaining--;
        if (newRemaining > 0) newRemaining--;
      }
      continue;
    }
    const match = HUNK_COUNT_RE.exec(line);
    if (match) {
      oldRemaining = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      newRemaining = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
    }
  }
  return { added, removed };
}

function finalizeDiff(input: {
  path: string;
  rawPatch: string;
  isNew?: true;
  located?: false;
  truncated?: true;
}): WireToolDiff | undefined {
  if (!input.rawPatch) return undefined;
  const cleanPath = redactSingleLinePath(input.path, redactSecretsInText);
  const cleanPatch = redactDiffPatch(input.rawPatch, (line) => redactSecretsInText(line));
  const { added, removed } = countPatchChanges(cleanPatch);
  if (added === 0 && removed === 0) return undefined;

  const allLines = cleanPatch.split("\n");
  const kept: string[] = [];
  let chars = 0;
  let truncated = input.truncated === true;

  for (const line of allLines) {
    if (kept.length >= TOOL_DIFF_MAX_LINES) {
      truncated = true;
      break;
    }
    const nextChars = chars + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextChars > TOOL_DIFF_MAX_CHARS) {
      if (kept.length === 0) {
        kept.push(line.slice(0, TOOL_DIFF_MAX_CHARS));
      }
      truncated = true;
      break;
    }
    kept.push(line);
    chars = nextChars;
  }

  return {
    path: cleanPath,
    patch: kept.join("\n"),
    added,
    removed,
    ...(input.isNew ? { isNew: true } : {}),
    ...(input.located === false ? { located: false } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

function maskHunksWithText(hunks: readonly DiffHunk[], oldText: string, newText: string, initialInPem = false): DiffHunk[] {
  const oldScrubbed = scrubSourceTextLines(oldText, redactSecretsInText, initialInPem);
  const newScrubbed = scrubSourceTextLines(newText, redactSecretsInText, initialInPem);
  return hunks.map((hunk) => ({
    ...hunk,
    lines: maskHunkSourceLines(hunk, oldScrubbed, newScrubbed),
  }));
}

function chunkLineCount(normText: string): number {
  const end = normText.endsWith("\n") ? normText.length - 1 : normText.length;
  let lines = 1;
  for (let pos = normText.indexOf("\n"); pos !== -1 && pos < end; pos = normText.indexOf("\n", pos + 1)) {
    lines++;
  }
  return lines;
}

function synthesizeFromChunks(input: {
  path: string;
  chunks: readonly ReplacementChunk[];
  cwd?: string;
  allowDiskRead: boolean;
  onDiskRead?: () => void;
}): WireToolDiff | typeof OMITTED | undefined {
  const textSize = input.chunks.reduce((sum, chunk) => sum + chunk.oldText.length + chunk.newText.length, 0);
  if (textSize > EDIT_TEXT_BUDGET) return OMITTED;

  let budget = EDIT_DIFF_BUDGET;
  let placementWork = 0;
  let fileText: string | undefined;
  let lineStarts: number[] | undefined;
  let pemIndex: FilePemIndex | undefined;
  let fileRead = false;
  let displayPath = normalizeDisplayPath(input.path, input.cwd);

  const placed: Array<{
    start: number;
    end: number;
    offset: number;
    oldLen: number;
    normNew: string;
    hunks: DiffHunk[];
  }> = [];
  const snippets: DiffHunk[] = [];

  for (const chunk of input.chunks) {
    if (chunk.oldText === "") return OMITTED;
    const targetEndsLine = chunk.oldText.endsWith("\n");
    if (chunk.newText === "" ? !targetEndsLine : targetEndsLine !== chunk.newText.endsWith("\n")) {
      return OMITTED;
    }
    if (chunk.oldText === chunk.newText) continue;

    const rawHunks = snippetHunks(chunk.oldText, chunk.newText, budget);
    if (rawHunks === undefined || rawHunks.length === 0) return OMITTED;
    budget -= changedLineCount(rawHunks);
    if (budget < 0) return OMITTED;

    const normOld = normalizeEol(chunk.oldText);
    const normNew = normalizeEol(chunk.newText);
    let match: { readonly line: number; readonly offset: number } | undefined;
    if (input.allowDiskRead && input.cwd) {
      if (!fileRead) {
        fileRead = true;
        input.onDiskRead?.();
        const disk = readPreEditWorkspaceFile(input.path, input.cwd);
        if (disk.kind === "file") {
          fileText = normalizeEol(disk.text);
          lineStarts = buildLineStarts(fileText);
          pemIndex = createFilePemIndex(fileText);
          displayPath = disk.displayPath;
        } else if (disk.kind === "missing") {
          displayPath = disk.displayPath;
        }
      }
      if (fileText !== undefined && lineStarts !== undefined) {
        const win = placementWindow(fileText, lineStarts, normOld, chunk.startLine, chunk.endLine);
        if (win !== undefined) {
          placementWork += Math.max(1, win.sliceEnd - win.searchStart);
          if (placementWork > EDIT_PLACEMENT_WORK_BUDGET) return OMITTED;
          match = locateUniqueMatch(fileText, lineStarts, normOld, win);
        }
      }
    }

    if (match === undefined) {
      if (placed.length > 0) return OMITTED;
      let startsInPem = false;
      if (pemIndex !== undefined && fileText !== undefined) {
        placementWork += Math.max(1, fileText.length);
        if (placementWork > EDIT_PLACEMENT_WORK_BUDGET) return OMITTED;
        startsInPem = pemIndex.snippetHitsPemBody(normOld);
      }
      snippets.push(...maskHunksWithText(rawHunks, normOld, normNew, startsInPem));
    } else {
      if (snippets.length > 0) return OMITTED;
      const end = match.line + chunkLineCount(normOld) - 1;
      if (placed.some((item) => match.line <= item.end && item.start <= end)) return OMITTED;
      placed.push({
        start: match.line,
        end,
        offset: match.offset,
        oldLen: normOld.length,
        normNew,
        hunks: rawHunks,
      });
    }
  }

  if (placed.length > 0 && fileText !== undefined) {
    const sorted = [...placed].sort((left, right) => left.start - right.start);
    let shift = 0;
    let cursor = 0;
    const rebuiltParts: string[] = [];
    const placedHunks: DiffHunk[] = [];
    for (const item of sorted) {
      if (item.offset < cursor) return OMITTED;
      rebuiltParts.push(fileText.slice(cursor, item.offset), item.normNew);
      cursor = item.offset + item.oldLen;
      let itemShift = 0;
      for (const hunk of item.hunks) {
        placedHunks.push({
          ...hunk,
          oldStart: hunk.oldStart + item.start - 1,
          newStart: hunk.newStart + item.start - 1 + shift,
        });
        itemShift += hunk.newLines - hunk.oldLines;
      }
      shift += itemShift;
    }
    rebuiltParts.push(fileText.slice(cursor));
    const fullNewText = rebuiltParts.join("");
    const maskedHunks = maskHunksWithText(placedHunks, fileText, fullNewText, false);
    return finalizeDiff({ path: displayPath, rawPatch: formatFilePatch(maskedHunks) });
  }

  return finalizeDiff({
    path: displayPath,
    rawPatch: formatFilePatch(snippets),
    located: false,
  });
}

function synthesizeFromAcpContent(
  entries: readonly AcpDiffContentEntry[],
  cwd?: string,
  truncatedByFiles = false,
): WireToolDiff | undefined {
  if (entries.length === 0) return undefined;
  const emitted: Array<{ displayPath: string; isNew: boolean; hunks: DiffHunk[] }> = [];
  let budget = EDIT_DIFF_BUDGET;

  for (const entry of entries) {
    const oldText = entry.isNew ? "" : entry.oldText ?? "";
    if (oldText.length + entry.newText.length > EDIT_TEXT_BUDGET) return undefined;
    const displayPath = normalizeDisplayPath(entry.path, cwd);
    const normOld = normalizeEol(oldText);
    const normNew = normalizeEol(entry.newText);

    const rawHunks = entry.isNew
      ? newFileHunks(normNew)
      : diffTextHunks(normOld, normNew, budget);
    if (!rawHunks) return undefined;
    if (rawHunks.length === 0) continue;
    if (!entry.isNew) {
      budget -= changedLineCount(rawHunks);
      if (budget < 0) return undefined;
    }

    const hunks = maskHunksWithText(rawHunks, normOld, normNew, false);
    emitted.push({ displayPath, isNew: entry.isNew, hunks });
  }

  if (emitted.length === 0) return undefined;
  const firstPath = emitted[0]!.displayPath;
  const allNew = emitted.every((item) => item.isNew);
  const sections = emitted.map((item) =>
    formatFilePatch(
      item.hunks,
      emitted.length > 1
        ? { oldPath: item.isNew ? "/dev/null" : `a/${item.displayPath}`, newPath: `b/${item.displayPath}` }
        : undefined,
    ),
  );
  return finalizeDiff({
    path: firstPath,
    rawPatch: sections.join("\n"),
    ...(allNew ? { isNew: true } : {}),
    ...(truncatedByFiles ? { truncated: true } : {}),
  });
}

export interface CaptureAcpEditDiffOptions {
  cwd?: string;
  allowDiskRead: boolean;
  status?: unknown;
  onDiskRead?: () => void;
}

/** Captures a bounded, redacted pre-edit unified diff for an ACP edit/write tool call, or undefined when inapplicable/omitted. */
export function captureAcpEditDiff(
  fields: ToolCallFields,
  options: CaptureAcpEditDiffOptions,
): WireToolDiff | undefined {
  if (options.status === "failed") return undefined;

  const { entries: contentDiffs, truncatedByFiles } = extractAcpDiffEntries(fields.content);
  const toolName = normalizeToolName(fields.title);
  const isEditCall =
    contentDiffs.length > 0 ||
    fields.kind === "edit" ||
    EDIT_TOOL_NAMES.has(toolName);
  if (!isEditCall) return undefined;

  if (hasTruncatedText(fields.rawInput)) return undefined;
  if (contentDiffs.some((entry) => hasTruncatedText(entry.oldText) || hasTruncatedText(entry.newText))) {
    return undefined;
  }

  const loc = firstLocation(fields.locations);
  const rawInputPath = isPlainObject(fields.rawInput)
    ? firstNonEmptyStringKey(fields.rawInput, PATH_KEYS)
    : undefined;
  const targetPath = rawInputPath ?? loc.path ?? contentDiffs[0]?.path;

  const chunks = extractReplacementChunks(fields.rawInput, loc.line);
  if (chunks && targetPath) {
    const chunkResult = synthesizeFromChunks({
      path: targetPath,
      chunks,
      cwd: options.cwd,
      allowDiskRead: options.allowDiskRead,
      onDiskRead: options.onDiskRead,
    });
    if (chunkResult === OMITTED) return undefined;
    if (chunkResult) return chunkResult;
  }

  const wholeFileText = extractWholeFileWrite(fields.rawInput, toolName);
  if (wholeFileText !== undefined && targetPath) {
    if (wholeFileText.length > EDIT_TEXT_BUDGET) return undefined;
    if (options.allowDiskRead && options.cwd) {
      options.onDiskRead?.();
      const disk = readPreEditWorkspaceFile(targetPath, options.cwd);
      if (disk.kind === "missing") {
        const normNew = normalizeEol(wholeFileText);
        const hunks = maskHunksWithText(newFileHunks(normNew), "", normNew, false);
        return finalizeDiff({
          path: disk.displayPath,
          rawPatch: formatFilePatch(hunks),
          isNew: true,
        });
      }
      if (disk.kind === "file") {
        const before = normalizeEol(disk.text);
        const after = normalizeEol(wholeFileText);
        if (before === after) {
          return options.status === "in_progress"
            ? synthesizeFromAcpContent(contentDiffs, options.cwd, truncatedByFiles)
            : undefined;
        }
        if (before.length + after.length > EDIT_TEXT_BUDGET) return undefined;
        const rawHunks = diffTextHunks(before, after, EDIT_DIFF_BUDGET);
        if (!rawHunks || rawHunks.length === 0) return undefined;
        const hunks = maskHunksWithText(rawHunks, before, after, false);
        return finalizeDiff({
          path: disk.displayPath,
          rawPatch: formatFilePatch(hunks),
        });
      }
    }
    return synthesizeFromAcpContent(contentDiffs, options.cwd, truncatedByFiles);
  }

  return synthesizeFromAcpContent(contentDiffs, options.cwd, truncatedByFiles);
}
