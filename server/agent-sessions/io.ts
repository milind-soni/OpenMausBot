import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createZstdDecompress } from "node:zlib";

import { validateBotCwd } from "../bot-cwd.ts";

export type JsonRow = Record<string, unknown>;

const MAX_DATE_MS = 8_640_000_000_000_000;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const JSON_SCALAR = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/;
const LITERAL_LETTERS: ReadonlySet<number> = new Set([..."truefalsn"].map((ch) => ch.charCodeAt(0)));

export class LruCache<K, V> {
  private readonly entries = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export function parseJsonObject(line: string): JsonRow | undefined {
  if (!line.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonRow) : undefined;
  } catch {
    return undefined;
  }
}

export function parseJsonLines(lines: readonly string[]): JsonRow[] {
  const rows: JsonRow[] = [];
  for (const line of lines) {
    if (!line) continue;
    const row = parseJsonObject(line);
    if (row) rows.push(row);
  }
  return rows;
}

export function parseTimestampMs(value: unknown): number | null {
  let ms = Number.NaN;
  if (typeof value === "string") ms = Date.parse(value);
  else if (typeof value === "number" && Number.isFinite(value) && value > 0) ms = value > 1_000_000_000_000 ? value : value * 1000;
  return Number.isFinite(ms) && ms > 0 && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

export function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  const code = text.charCodeAt(maxChars - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

export function oneLine(text: string, maxChars: number): string {
  return sliceSurrogateSafe(text.replace(/\s+/gu, " ").trim(), maxChars);
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Stable stamp for a non-symlink regular file, or "" when absent/unreadable. */
export function fileStamp(path: string): string {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink()) return "";
    return `${Math.trunc(stats.mtimeMs)}:${stats.size}`;
  } catch {
    return "";
  }
}

/** Uses the same working-folder check as import so list rows and import admission never disagree. */
export function isUsableFolder(cwd: string | null): boolean {
  if (!cwd) return false;
  const checked = validateBotCwd(cwd);
  return checked.ok && Boolean(checked.cwd);
}

/** Atomic file write in `dirname(target)` using exclusive temp file + rename so crashes never leave partial files. */
export function writeFileAtomic(target: string, content: string | Buffer, mode = 0o600): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(temp, "wx", mode);
    writeFileSync(fd, content);
    closeSync(fd);
    fd = null;
    renameSync(temp, target);
  } catch (error) {
    if (fd !== null) try { closeSync(fd); } catch {}
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

/**
 * Extracts raw JSON slices for only the wanted top-level keys of a one-line JSON object.
 * Skipped values are bracket-matched without parsing, avoiding allocating huge payloads.
 */
export function readJsonObjectMembers(line: string, wanted: ReadonlySet<string>): Map<string, string> | null {
  const members = new Map<string, string>();
  let index = skipJsonWs(line, 0);
  if (line.charCodeAt(index) !== OPEN_BRACE) return null;
  index = skipJsonWs(line, index + 1);
  if (line.charCodeAt(index) === CLOSE_BRACE) return skipJsonWs(line, index + 1) >= line.length ? members : null;
  for (;;) {
    if (line.charCodeAt(index) !== QUOTE) return null;
    const keyEnd = jsonStringEnd(line, index);
    if (keyEnd === -1) return null;
    const key = jsonKey(line, index, keyEnd);
    index = skipJsonWs(line, keyEnd);
    if (key === null || line.charCodeAt(index) !== COLON) return null;
    const valueStart = skipJsonWs(line, index + 1);
    const valueEnd = jsonValueEnd(line, valueStart);
    if (valueEnd === -1) return null;
    if (wanted.has(key)) members.set(key, line.slice(valueStart, valueEnd));
    index = skipJsonWs(line, valueEnd);
    const separator = line.charCodeAt(index);
    if (separator === CLOSE_BRACE) return skipJsonWs(line, index + 1) >= line.length ? members : null;
    if (separator !== COMMA) return null;
    index = skipJsonWs(line, index + 1);
  }
}

function jsonKey(line: string, start: number, end: number): string | null {
  const raw = line.slice(start, end);
  if (!raw.includes("\\")) return raw.slice(1, -1);
  try {
    const key: unknown = JSON.parse(raw);
    return typeof key === "string" ? key : null;
  } catch {
    return null;
  }
}

function jsonStringEnd(line: string, start: number): number {
  let from = start + 1;
  for (;;) {
    const quote = line.indexOf('"', from);
    if (quote === -1) return -1;
    let backslashes = 0;
    while (line.charCodeAt(quote - 1 - backslashes) === BACKSLASH) backslashes += 1;
    if (backslashes % 2 === 0) return quote + 1;
    from = quote + 1;
  }
}

function jsonValueEnd(line: string, start: number): number {
  const first = line.charCodeAt(start);
  if (first === QUOTE) return jsonStringEnd(line, start);
  if (first !== OPEN_BRACE && first !== OPEN_BRACKET) {
    let index = start;
    while (index < line.length && !isJsonScalarEnd(line.charCodeAt(index))) index += 1;
    return index > start && JSON_SCALAR.test(line.slice(start, index)) ? index : -1;
  }
  const closers: number[] = [];
  let index = start;
  while (index < line.length) {
    const code = line.charCodeAt(index);
    if (code === QUOTE) {
      index = jsonStringEnd(line, index);
      if (index === -1) return -1;
      continue;
    }
    if (code === OPEN_BRACE) closers.push(CLOSE_BRACE);
    else if (code === OPEN_BRACKET) closers.push(CLOSE_BRACKET);
    else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      if (closers.pop() !== code) return -1;
      if (closers.length === 0) return index + 1;
    } else if (!isJsonStructOrScalar(code)) {
      return -1;
    }
    index += 1;
  }
  return -1;
}

function isJsonStructOrScalar(code: number): boolean {
  return (
    code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === COMMA || code === COLON
    || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2b || code === 0x2e || code === 0x45 || code === 0x65
    || LITERAL_LETTERS.has(code)
  );
}

function isJsonScalarEnd(code: number): boolean {
  return code === COMMA || code === CLOSE_BRACE || code === CLOSE_BRACKET || code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipJsonWs(line: string, index: number): number {
  for (;;) {
    const code = line.charCodeAt(index);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return index;
    index += 1;
  }
}

export interface EdgeLinesResult {
  headLines: string[];
  tailLines: string[];
  wholeFile: boolean;
}

const DEFAULT_HEAD_BYTES = 256 * 1024;
const DEFAULT_TAIL_BYTES = 64 * 1024;
/** Upper bound when expanding past an oversized single line (e.g. inline base64 image or large tool result). */
const MAX_EDGE_EXPAND_BYTES = 2 * 1024 * 1024;

function splitCompleteLines(text: string, trimLeadingPartial: boolean, trimTrailingPartial: boolean): string[] {
  let slice = text;
  if (trimLeadingPartial) {
    const firstNl = slice.indexOf("\n");
    if (firstNl < 0) return [];
    slice = slice.slice(firstNl + 1);
  }
  if (trimTrailingPartial) {
    const lastNl = slice.lastIndexOf("\n");
    if (lastNl < 0) return [];
    slice = slice.slice(0, lastNl);
  }
  return slice.split(/\r?\n/).filter(Boolean);
}

/**
 * Reads the head and tail lines of a plain JSONL file. Expands up to `maxExpandBytes` when a single oversized
 * line spans the entire default head or tail window so sessions with large first/last lines are never dropped.
 */
export function readPlainEdgeLines(
  file: string,
  size: number,
  options: { headBytes?: number; tailBytes?: number; maxExpandBytes?: number } = {},
): EdgeLinesResult {
  const headBytes = options.headBytes ?? DEFAULT_HEAD_BYTES;
  const tailBytes = options.tailBytes ?? DEFAULT_TAIL_BYTES;
  const maxExpand = options.maxExpandBytes ?? MAX_EDGE_EXPAND_BYTES;
  if (size <= 0) return { headLines: [], tailLines: [], wholeFile: true };
  let handle: number;
  try {
    handle = openSync(file, "r");
  } catch {
    return { headLines: [], tailLines: [], wholeFile: false };
  }
  try {
    if (size <= headBytes + tailBytes) {
      const buffer = Buffer.alloc(size);
      const length = readSync(handle, buffer, 0, size, 0);
      const lines = buffer.subarray(0, length).toString("utf8").split(/\r?\n/).filter(Boolean);
      return { headLines: lines, tailLines: [], wholeFile: true };
    }
    let headLen = Math.min(headBytes, size);
    let headLines: string[] = [];
    while (headLen <= Math.min(size, maxExpand)) {
      const buffer = Buffer.alloc(headLen);
      const read = readSync(handle, buffer, 0, headLen, 0);
      const hitEof = read < headLen || headLen >= size;
      headLines = splitCompleteLines(buffer.subarray(0, read).toString("utf8"), false, !hitEof);
      if (headLines.length > 0 || hitEof || headLen >= maxExpand) break;
      headLen = Math.min(size, maxExpand, headLen * 2);
    }
    let tailLen = Math.min(tailBytes, size);
    let tailLines: string[] = [];
    while (tailLen <= Math.min(size, maxExpand)) {
      const offset = size - tailLen;
      const buffer = Buffer.alloc(tailLen);
      const read = readSync(handle, buffer, 0, tailLen, offset);
      tailLines = splitCompleteLines(buffer.subarray(0, read).toString("utf8"), offset > 0, false);
      if (tailLines.length > 0 || offset === 0 || tailLen >= maxExpand) break;
      tailLen = Math.min(size, maxExpand, tailLen * 2);
    }
    return { headLines, tailLines, wholeFile: false };
  } catch {
    return { headLines: [], tailLines: [], wholeFile: false };
  } finally {
    closeSync(handle);
  }
}

/**
 * Streams a zstd-compressed JSONL file up to `maxDecompressedBytes`, collecting head lines and a bounded
 * ring of tail lines so archived transcripts larger than the head window still expose their latest preview/model/cwd.
 */
export function readZstdEdgeLines(
  file: string,
  options: { headBytes?: number; tailMaxLines?: number; maxDecompressedBytes?: number } = {},
): Promise<EdgeLinesResult> {
  const headBytes = options.headBytes ?? DEFAULT_HEAD_BYTES;
  const tailMaxLines = options.tailMaxLines ?? 128;
  const maxBytes = options.maxDecompressedBytes ?? 512 * 1024;
  return new Promise((resolve) => {
    let settled = false;
    const source = createReadStream(file);
    const stream = source.pipe(createZstdDecompress());
    const finish = (result: EdgeLinesResult) => {
      if (settled) return;
      settled = true;
      source.destroy();
      stream.destroy();
      resolve(result);
    };
    const headLines: string[] = [];
    const tailLines: string[] = [];
    const decoder = new StringDecoder("utf8");
    let headSize = 0;
    let totalBytes = 0;
    let carry = "";
    let reachedEnd = true;
    const pushLine = (line: string) => {
      if (!line) return;
      if (headSize < headBytes || headLines.length === 0) {
        headLines.push(line);
        headSize += line.length + 1;
      } else {
        tailLines.push(line);
        if (tailLines.length > tailMaxLines) tailLines.shift();
      }
    };
    stream.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      const text = carry + decoder.write(chunk);
      const parts = text.split(/\r?\n/);
      carry = parts.pop() ?? "";
      for (const line of parts) pushLine(line);
      if (totalBytes >= maxBytes) {
        reachedEnd = false;
        finish({ headLines, tailLines, wholeFile: false });
      }
    });
    source.on("error", () => finish({ headLines, tailLines, wholeFile: false }));
    stream.on("error", () => finish({ headLines, tailLines, wholeFile: false }));
    stream.on("end", () => {
      const remaining = carry + decoder.end();
      if (remaining) {
        for (const line of remaining.split(/\r?\n/)) pushLine(line);
      }
      finish({ headLines, tailLines, wholeFile: reachedEnd && tailLines.length === 0 });
    });
  });
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
