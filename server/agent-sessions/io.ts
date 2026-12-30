import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";

import { validateBotCwd } from "../bot-cwd.ts";
import { AGENT_SESSION_SAFE_ID, AGENT_SESSION_UUID } from "./types.ts";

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
  if (!line) return undefined;
  const first = line.charCodeAt(0);
  if (first !== OPEN_BRACE && !line.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonRow) : undefined;
  } catch {
    return undefined;
  }
}

/** Iterates non-empty lines without allocating a full split array; returning `false` stops early. */
export function forEachNonEmptyLine(text: string, visit: (line: string) => boolean | void): void {
  const len = text.length;
  let start = 0;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    const lineEnd = end > start && text.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    if (lineEnd > start) {
      if (visit(text.slice(start, lineEnd)) === false) return;
    }
    start = end + 1;
  }
}

const NON_ASCII = /[\u0080-\uffff]/;

/** Skips Unicode NFC normalization when a string is pure ASCII (already normalized). */
export function normalizeNfcFast(text: string): string {
  return NON_ASCII.test(text) ? text.normalize("NFC") : text;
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
  if (typeof value === "string") {
    ms = Date.parse(value);
  } else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Normalize seconds, milliseconds, microseconds (Muse), and nanoseconds (Go/Antigravity) to epoch ms.
    if (value >= 1e17) ms = Math.trunc(value / 1_000_000);
    else if (value >= 1e14) ms = Math.trunc(value / 1_000);
    else if (value >= 1e11) ms = value;
    else ms = value * 1_000;
  }
  return Number.isFinite(ms) && ms > 0 && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

export function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Rejects traversal segments and control chars while allowing UUIDs and prefixed IDs (`ses_...`, `session-...`). */
export function isSafeSessionId(id: string): boolean {
  const trimmed = id.trim();
  return AGENT_SESSION_SAFE_ID.test(trimmed) && !trimmed.includes("..");
}

/** Lowercases UUIDs for canonical equality while preserving case-sensitive IDs such as OpenCode Base62 keys. */
export function normalizeFlexSessionId(id: string): string {
  const trimmed = id.trim();
  return AGENT_SESSION_UUID.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** Converts a `file://` URI to a local filesystem path, or passes through an already-absolute path. */
export function fileUriToPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file:")) {
    try {
      const converted = fileURLToPath(trimmed);
      return converted && isAbsolute(converted) ? converted : null;
    } catch {
      return null;
    }
  }
  return isAbsolute(trimmed) ? trimmed : null;
}

/** Opens a regular non-symlink SQLite database in read-only mode with a short busy timeout. */
export function openReadOnlySqlite(file: string): DatabaseSync | null {
  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    return db;
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): JsonRow | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRow) : undefined;
}

export function stringField(row: JsonRow | undefined, ...keys: string[]): string {
  if (!row) return "";
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function formatProviderModel(provider: string, model: string): string | null {
  if (!model) return null;
  if (!provider || model.startsWith(`${provider}/`)) return model;
  return `${provider}/${model}`;
}

export function regularFileExists(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isFile() && !stats.isSymbolicLink() && stats.size > 0;
  } catch {
    return false;
  }
}

export function regularDirExists(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Combined change stamp of a SQLite database file and its optional WAL sibling. */
export function sqliteFileStamp(file: string): string {
  const main = fileStamp(file);
  if (!main) return "";
  const wal = fileStamp(`${file}-wal`);
  return wal ? `${main}|${wal}` : main;
}

/**
 * Change stamp for a SQLite DB and its WAL that treats empty 0-byte `-wal` files (left by clean read-only opens)
 * as absent so warm discovery caches are never invalidated by our own read-only queries.
 */
export function sqliteNonEmptyWalStamp(file: string): string {
  const main = fileStamp(file);
  if (!main) return "";
  try {
    const wal = lstatSync(`${file}-wal`);
    if (wal.isFile() && !wal.isSymbolicLink() && wal.size > 0) {
      return `${main}|${Math.trunc(wal.mtimeMs)}:${wal.size}`;
    }
  } catch {}
  return main;
}

/** Returns the top-level JSON scalar prefix up to the first nested `{` or `[` value. */
export function topLevelHeadPrefix(headText: string): string {
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < headText.length; i += 1) {
    const ch = headText.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 0x5c) escaped = true;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) { inString = true; continue; }
    if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
      if (depth === 2) return headText.slice(0, i);
    } else if (ch === 0x7d || ch === 0x5d) {
      depth -= 1;
    }
  }
  return headText;
}

/** Returns trailing top-level scalar fields sitting after the last nested `}` or `]` closer. */
export function topLevelScalarTail(tailText: string): string {
  for (let i = tailText.length - 2; i >= 0; i -= 1) {
    const ch = tailText.charCodeAt(i);
    if (ch !== 0x7d && ch !== 0x5d) continue;
    const after = tailText.slice(i + 1);
    if (after.startsWith(',"') || after.startsWith(', "')) {
      return !after.includes("{") && !after.includes("[") ? after : "";
    }
    return "";
  }
  return "";
}

export function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  const code = text.charCodeAt(maxChars - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

export function oneLine(text: string, maxChars: number): string {
  const windowLen = maxChars * 4 + 64;
  if (text.length > windowLen) {
    const trimmed = text.trimStart();
    if (trimmed.length > windowLen) {
      const collapsed = sliceSurrogateSafe(trimmed, windowLen).replace(/\s+/gu, " ").trimEnd();
      if (collapsed.length >= maxChars) return sliceSurrogateSafe(collapsed, maxChars);
    }
    return sliceSurrogateSafe(trimmed.replace(/\s+/gu, " ").trim(), maxChars);
  }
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
const FAST_HEAD_BYTES = 16 * 1024;
const FAST_TAIL_BYTES = 16 * 1024;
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
 * Two-stage edge reader: reads a compact 16 KB head + 16 KB tail first, and expands to the full
 * 256 KB + 64 KB window only when the caller reports that the fast slice lacked required metadata.
 */
export function readAdaptivePlainEdgeLines(
  file: string,
  size: number,
  isSufficient?: (result: EdgeLinesResult) => boolean,
): EdgeLinesResult {
  const fast = readPlainEdgeLines(file, size, { headBytes: FAST_HEAD_BYTES, tailBytes: FAST_TAIL_BYTES });
  if (fast.wholeFile || !isSufficient || isSufficient(fast)) return fast;
  return readPlainEdgeLines(file, size);
}

/** Iterates non-empty lines of a UTF-8 Buffer via SIMD `indexOf(0x0a)` without decoding skipped lines. */
export function forEachNonEmptyLineBuffer(
  buffer: Buffer,
  visit: (start: number, end: number) => boolean | void,
): void {
  const len = buffer.length;
  let pos = 0;
  while (pos < len) {
    let nl = buffer.indexOf(0x0a, pos);
    if (nl < 0) nl = len;
    const end = nl > pos && buffer[nl - 1] === 0x0d ? nl - 1 : nl;
    if (end > pos && visit(pos, end) === false) return;
    pos = nl + 1;
  }
}

/**
 * Reads the RFC 8878 Frame_Content_Size from a zstd frame header, or null when omitted or non-zstd.
 */
export function zstdFrameContentSize(header: Buffer): number | null {
  if (header.length < 6) return null;
  if (header[0] !== 0x28 || header[1] !== 0xb5 || header[2] !== 0x2f || header[3] !== 0xfd) return null;
  const fhd = header[4]!;
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = ((fhd >>> 5) & 1) === 1;
  const dictIdFlag = fhd & 3;
  const dictIdSize = dictIdFlag === 0 ? 0 : 1 << (dictIdFlag - 1);
  const windowDescSize = singleSegment ? 0 : 1;
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (fcsSize === 0) return null;
  const offset = 5 + windowDescSize + dictIdSize;
  if (header.length < offset + fcsSize) return null;
  if (fcsSize === 1) return header[offset]!;
  if (fcsSize === 2) return header.readUInt16LE(offset) + 256;
  if (fcsSize === 4) return header.readUInt32LE(offset);
  const big = header.readBigUInt64LE(offset);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.MAX_SAFE_INTEGER;
}

const INITIAL_ZSTD_CHUNK = 64 * 1024;

/**
 * Reads head lines and a bounded ring of tail lines from a zstd-compressed JSONL file.
 * Small archives whose RFC 8878 content size fits in `maxDecompressedBytes` decompress synchronously;
 * larger archives feed an initial 64 KB compressed chunk directly before opening a stream if needed.
 */
export function readZstdEdgeLines(
  file: string,
  options: {
    headBytes?: number;
    tailMaxLines?: number;
    maxDecompressedBytes?: number;
    shouldStop?: (line: string, lineIndex: number, decompressedBytes: number) => boolean;
  } = {},
): Promise<EdgeLinesResult> {
  const headBytes = options.headBytes ?? DEFAULT_HEAD_BYTES;
  const tailMaxLines = options.tailMaxLines ?? 128;
  const maxBytes = options.maxDecompressedBytes ?? 512 * 1024;
  const shouldStop = options.shouldStop;

  let fileSize = 0;
  let initialChunk: Buffer;
  let initialRead = 0;

  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) {
      return Promise.resolve({ headLines: [], tailLines: [], wholeFile: false });
    }
    fileSize = stats.size;
    const fd = openSync(file, "r");
    let compressed: Buffer | null = null;
    try {
      const probeLen = Math.min(fileSize, INITIAL_ZSTD_CHUNK);
      initialChunk = Buffer.allocUnsafe(probeLen);
      initialRead = readSync(fd, initialChunk, 0, probeLen, 0);
      if (initialRead < probeLen) initialChunk = initialChunk.subarray(0, initialRead);
      const fcs = zstdFrameContentSize(initialChunk);
      const canSync = fcs !== null
        ? fcs <= maxBytes && fileSize <= 512 * 1024
        : fileSize <= 48 * 1024;
      if (canSync) {
        if (initialRead >= fileSize) {
          compressed = initialChunk;
        } else {
          compressed = Buffer.allocUnsafe(fileSize);
          initialChunk.copy(compressed, 0, 0, initialRead);
          const rest = readSync(fd, compressed, initialRead, fileSize - initialRead, initialRead);
          if (initialRead + rest < fileSize) compressed = compressed.subarray(0, initialRead + rest);
        }
      }
    } finally {
      closeSync(fd);
    }
    if (compressed) {
      try {
        const decompressed = zstdDecompressSync(compressed, { maxOutputLength: maxBytes });
        const headLines: string[] = [];
        const tailRing: string[] = [];
        let tailWrite = 0;
        let tailCount = 0;
        let headSize = 0;
        forEachNonEmptyLine(decompressed.toString("utf8"), (line) => {
          if (headSize < headBytes || headLines.length === 0) {
            headLines.push(line);
            headSize += line.length + 1;
          } else if (tailMaxLines > 0) {
            tailRing[tailWrite] = line;
            tailWrite = (tailWrite + 1) % tailMaxLines;
            if (tailCount < tailMaxLines) tailCount += 1;
          }
        });
        const tailLines = tailCount === 0
          ? []
          : tailCount < tailMaxLines
            ? tailRing.slice(0, tailCount)
            : [...tailRing.slice(tailWrite), ...tailRing.slice(0, tailWrite)];
        return Promise.resolve({ headLines, tailLines, wholeFile: tailLines.length === 0 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ERR_BUFFER_TOO_LARGE") {
          return Promise.resolve({ headLines: [], tailLines: [], wholeFile: false });
        }
      }
    }
  } catch {
    return Promise.resolve({ headLines: [], tailLines: [], wholeFile: false });
  }

  return new Promise((resolve) => {
    let settled = false;
    let source: ReturnType<typeof createReadStream> | null = null;
    const stream = createZstdDecompress();
    const finish = (result: EdgeLinesResult) => {
      if (settled) return;
      settled = true;
      source?.destroy();
      stream.destroy();
      resolve(result);
    };
    const headLines: string[] = [];
    const tailRing: string[] = [];
    let tailWrite = 0;
    let tailCount = 0;
    const decoder = new StringDecoder("utf8");
    let headSize = 0;
    let totalBytes = 0;
    let lineIndex = 0;
    let carry = "";
    let reachedEnd = true;
    const collectTail = (): string[] => (
      tailCount === 0
        ? []
        : tailCount < tailMaxLines
          ? tailRing.slice(0, tailCount)
          : [...tailRing.slice(tailWrite), ...tailRing.slice(0, tailWrite)]
    );
    const pushLine = (line: string): boolean => {
      if (!line) return false;
      if (headSize < headBytes || headLines.length === 0) {
        headLines.push(line);
        headSize += line.length + 1;
      } else if (tailMaxLines > 0) {
        tailRing[tailWrite] = line;
        tailWrite = (tailWrite + 1) % tailMaxLines;
        if (tailCount < tailMaxLines) tailCount += 1;
      }
      const idx = lineIndex;
      lineIndex += 1;
      if (shouldStop?.(line, idx, totalBytes)) {
        reachedEnd = false;
        finish({ headLines, tailLines: collectTail(), wholeFile: false });
        return true;
      }
      return false;
    };
    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      const text = carry + decoder.write(chunk);
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const raw of parts) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line && pushLine(line)) return;
      }
      if (totalBytes >= maxBytes) {
        reachedEnd = false;
        finish({ headLines, tailLines: collectTail(), wholeFile: false });
      }
    });
    stream.on("error", () => finish({ headLines, tailLines: collectTail(), wholeFile: false }));
    stream.on("end", () => {
      if (settled) return;
      const remaining = carry + decoder.end();
      if (remaining) {
        for (const raw of remaining.split("\n")) {
          const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
          if (line && pushLine(line)) return;
        }
      }
      const tailLines = collectTail();
      finish({ headLines, tailLines, wholeFile: reachedEnd && tailLines.length === 0 });
    });

    if (initialRead >= fileSize) {
      stream.end(initialChunk);
    } else {
      stream.write(initialChunk);
      stream.flush(() => {
        if (settled) return;
        source = createReadStream(file, { start: initialRead, highWaterMark: 32 * 1024 });
        source.on("error", () => finish({ headLines, tailLines: collectTail(), wholeFile: false }));
        source.pipe(stream);
      });
    }
  });
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
