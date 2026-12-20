// Pre-edit file snapshotting, chunk placement, and unified patch generation
// adapt T3 Code's AntigravityEditLocation.ts, AntigravityProtocol.ts,
// AntigravityClientFiles.ts, and ACP diff handling (pingdotgg/t3code@6764796ffcc),
// Copyright 2026 T3 Tools Inc., used under the MIT License (third_party/t3-code/LICENSE).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WireToolDiff } from "../../../shared/wire-tool.ts";
import { redactSecretsInText } from "../../redact.ts";
import { inPemBeforeLine, maskHunkPemLines, pemBodyLineFlags, redactDiffPatch, snippetHitsPemBody } from "./edit-diff-redact.ts";
import type { ToolCallFields } from "./tool-call-details.ts";

export const PRE_EDIT_FILE_LIMIT = 1024 * 1024;
export const EDIT_TEXT_BUDGET = 256 * 1024;
export const EDIT_DIFF_BUDGET = 1_000;
export const TOOL_DIFF_MAX_CHARS = 8_000;
export const TOOL_DIFF_MAX_LINES = 200;
export const TOOL_DIFF_MAX_FILES = 5;

const DIFF_CONTEXT_LINES = 3;
const BINARY_PROBE_BYTES = 8 * 1024;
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

type DiskReadResult =
  | { kind: "file"; text: string; displayPath: string }
  | { kind: "missing"; displayPath: string }
  | { kind: "outside" | "binary" | "unreadable" };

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
    out.push(`--- ${header.oldPath}`);
    out.push(`+++ ${header.newPath}`);
  }
  for (const hunk of hunks) {
    out.push(formatHunkHeader(hunk));
    for (const line of hunk.lines) out.push(line);
  }
  return out.join("\n");
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosixRelative(realCwd: string, target: string): string {
  const rel = relative(realCwd, target);
  if (!rel) return basename(target);
  return rel.split(sep).join("/");
}

/** Canonicalizes the deepest existing ancestor so a symlinked directory above missing segments cannot escape `realCwd`. */
function canonicalizeWithMissingTail(candidate: string): { real: string; missing: boolean } | null {
  let current = candidate;
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return { real: tail.length > 0 ? join(real, ...tail) : real, missing: tail.length > 0 };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return null;
      // Refuse dangling symlinks instead of walking past them.
      try {
        lstatSync(current);
        return null;
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException | null)?.code !== "ENOENT") return null;
      }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/** Reads a pre-edit workspace file synchronously with symlink/root containment, no-TOCTOU open, size cap, and binary guard. */
export function readPreEditWorkspaceFile(rawPath: string, cwd: string): DiskReadResult {
  if (!rawPath || rawPath.includes("\0") || !cwd || cwd.includes("\0")) return { kind: "outside" };
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return { kind: "outside" };
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realCwd, rawPath);
  if (!isAbsolute(rawPath) && !isInsideRoot(realCwd, candidate)) return { kind: "outside" };

  let lstat: ReturnType<typeof lstatSync> | undefined;
  try {
    lstat = lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      const resolved = canonicalizeWithMissingTail(candidate);
      if (!resolved || !isInsideRoot(realCwd, resolved.real)) return { kind: "outside" };
      return { kind: "missing", displayPath: toPosixRelative(realCwd, resolved.real) };
    }
    return { kind: "unreadable" };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) return { kind: "outside" };

  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isInsideRoot(realCwd, realCandidate)) return { kind: "outside" };

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(realCandidate, openFlags);
  } catch {
    return { kind: "unreadable" };
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > PRE_EDIT_FILE_LIMIT) return { kind: "unreadable" };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(stat.size, 4096), 64 * 1024);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > PRE_EDIT_FILE_LIMIT) return { kind: "unreadable" };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES));
    if (probe.includes(0)) return { kind: "binary" };
    return { kind: "file", text: buf.toString("utf8"), displayPath: toPosixRelative(realCwd, realCandidate) };
  } catch {
    return { kind: "unreadable" };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function normalizeDisplayPath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  if (!cwd || !trimmed || trimmed.includes("\0")) return trimmed.replaceAll("\\", "/");
  try {
    const realCwd = realpathSync(cwd);
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realCwd, trimmed);
    if (!isAbsolute(trimmed) && !isInsideRoot(realCwd, candidate)) return trimmed.replaceAll("\\", "/");
    const canonical = canonicalizeWithMissingTail(candidate);
    if (canonical && isInsideRoot(realCwd, canonical.real)) {
      return toPosixRelative(realCwd, canonical.real);
    }
  } catch {}
  return trimmed.replaceAll("\\", "/");
}

/** Finds the single 1-based line where `snippet` matches on whole-line boundaries within `[from, to]`. */
export function uniqueStartLine(
  text: string | undefined,
  snippet: string,
  from = 1,
  to = Number.POSITIVE_INFINITY,
): number | undefined {
  if (text === undefined || snippet === "") return undefined;
  let found: { readonly line: number; readonly whole: boolean } | undefined;
  let line = 1;
  let lineStart = 0;
  let nextBreak = text.indexOf("\n");
  for (let index = text.indexOf(snippet); index !== -1; index = text.indexOf(snippet, index + 1)) {
    while (nextBreak !== -1 && nextBreak < index) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf("\n", lineStart);
    }
    if (line > to) break;
    if (line < from) continue;
    if (found !== undefined) return undefined;
    const end = index + snippet.length;
    const whole =
      index === lineStart && (end === text.length || snippet.endsWith("\n") || text[end] === "\n");
    found = { line, whole };
  }
  return found?.whole === true ? found.line : undefined;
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
  const cleanPath = redactSecretsInText(input.path);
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
  const oldPemFlags = pemBodyLineFlags(oldText, initialInPem);
  const newPemFlags = pemBodyLineFlags(newText, initialInPem);
  return hunks.map((hunk) => ({
    ...hunk,
    lines: maskHunkPemLines(hunk, oldPemFlags, newPemFlags),
  }));
}

function chunkLineCount(text: string): number {
  const normalized = normalizeEol(text);
  const withEol = normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  return splitTokens(withEol).length;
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
  let fileText: string | undefined;
  let fileRead = false;
  let displayPath = normalizeDisplayPath(input.path, input.cwd);

  const placed: Array<{ start: number; end: number; hunks: DiffHunk[] }> = [];
  const snippets: DiffHunk[] = [];

  for (const chunk of input.chunks) {
    if (chunk.oldText === "") return OMITTED;
    const targetEndsLine = chunk.oldText.endsWith("\n");
    if (
      chunk.newText === ""
        ? !targetEndsLine
        : targetEndsLine !== chunk.newText.endsWith("\n")
    ) {
      return OMITTED;
    }
    const rawHunks = snippetHunks(chunk.oldText, chunk.newText, budget);
    if (rawHunks === undefined || (rawHunks.length === 0 && chunk.oldText !== chunk.newText)) {
      return OMITTED;
    }
    budget -= changedLineCount(rawHunks);
    if (budget < 0) return OMITTED;

    const normOld = normalizeEol(chunk.oldText);
    const normNew = normalizeEol(chunk.newText);
    let start: number | undefined;
    if (input.allowDiskRead && input.cwd) {
      if (!fileRead) {
        fileRead = true;
        input.onDiskRead?.();
        const disk = readPreEditWorkspaceFile(input.path, input.cwd);
        if (disk.kind === "file") {
          fileText = normalizeEol(disk.text);
          displayPath = disk.displayPath;
        } else if (disk.kind === "missing") {
          displayPath = disk.displayPath;
        }
      }
      start = uniqueStartLine(fileText, normOld, chunk.startLine, chunk.endLine);
    }

    if (start === undefined) {
      snippets.push(...maskHunksWithText(rawHunks, normOld, normNew, snippetHitsPemBody(fileText, normOld)));
    } else {
      const startsInPem = inPemBeforeLine(fileText, start);
      const maskedHunks = maskHunksWithText(rawHunks, normOld, normNew, startsInPem);
      const end = start + chunkLineCount(chunk.oldText) - 1;
      placed.push({ start, end, hunks: maskedHunks });
    }
  }

  if (placed.length > 0 && snippets.length > 0) return OMITTED;

  if (placed.length > 0) {
    const sorted = [...placed].sort((left, right) => left.start - right.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.start <= sorted[i - 1]!.end) return OMITTED;
    }
    let shift = 0;
    const placedHunks = sorted.flatMap(({ start, hunks }) => {
      const shifted = hunks.map((hunk) => ({
        ...hunk,
        oldStart: hunk.oldStart + start - 1,
        newStart: hunk.newStart + start - 1 + shift,
      }));
      for (const hunk of hunks) shift += hunk.newLines - hunk.oldLines;
      return shifted;
    });
    return finalizeDiff({ path: displayPath, rawPatch: formatFilePatch(placedHunks) });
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
