// File tools a chat bot gets on this desktop's own computer. The app adds no rules of its own about which paths: the OS
// account decides what can be opened, and the person's approval level (the bridge's gate) decides what is asked.
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { createContext, Script } from "node:vm";

import type { ComputerFileTool } from "../packages/phone-protocol/src/computer-file-tools.ts";
import { redactSecretsInText, redactSecretsKeepingLines } from "../shared/redact.ts";
import type { ToolCall } from "./mcp-bridge.ts";

/** Size caps only so one call cannot stall a turn. */
export const HOST_FILE_READ_LIMIT = 10 * 1024 * 1024;
export const HOST_FILE_WRITE_LIMIT = 25 * 1024 * 1024;
export const HOST_FILE_READ_LINES = 400;
const PAGE_CHARS = 256 * 1024;
const LINE_CHARS = 4_000;
const LISTED = 500;
export const HOST_FILE_SEARCH_FILE_LIMIT = 2 * 1024 * 1024;
export const HOST_FILE_SEARCH_DEFAULT_MATCHES = 50;
export const HOST_FILE_SEARCH_MAX_MATCHES = 150;
export const HOST_FILE_SEARCH_EXCERPT = 220;
export const HOST_FILE_SEARCH_CHARS = 64 * 1024;
/** How many files a folder search collects before it stops. */
export const HOST_FILE_SEARCH_FILES = 20_000;
/** How long a regular-expression search may spend scanning lines in total before it is interrupted. */
export const HOST_FILE_SEARCH_REGEX_TIMEOUT_MS = 2_000;
const SEARCH_SKIP: ReadonlySet<string> = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build", "target"]);

const encoding = { type: "string", enum: ["utf8", "base64"], description: "utf8 (default) for text, base64 for any other file." };

/** What a bot on this computer is offered beside the screen tools. */
export const HOST_FILE_TOOLS = [
  {
    name: "list_files",
    description: "List a folder on this computer. With no path, lists the person's home folder.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Full path of the folder." } }, additionalProperties: false },
  },
  {
    name: "read_file",
    description: "Read a file on this computer, up to 10 MB. With start_line and/or end_line, returns that 1-indexed range of lines as L{n}: {line}, at most 400 lines per call (start_line alone reads 200); text only.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Full path of the file." },
        encoding,
        start_line: { type: "integer", minimum: 1, description: "First line to read, 1-indexed. With end_line alone, starts at 1." },
        end_line: { type: "integer", minimum: 1, description: "Last line to read, inclusive. With start_line alone, defaults to start_line + 199." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description: "Save a file on this computer, up to 25 MB, making any missing folders. An existing file is replaced only with overwrite: true. Answers with the real path saved.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Full path of the file." },
        content: { type: "string" },
        encoding,
        overwrite: { type: "boolean", description: "true to replace a file that is already there." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description: "Replace old_text with new_text in a UTF-8 text file on this computer, up to 10 MB. old_text must match exactly once unless replace_all is true. LF or CRLF works either way round; the file keeps its own line endings, BOM and POSIX mode bits. Nothing is written when old_text does not match.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Full path of the file." },
        old_text: { type: "string", description: "Exact passage to replace. Include enough surrounding text that it matches only once." },
        new_text: { type: "string", description: "Text to put in its place; may be empty to delete the passage." },
        replace_all: { type: "boolean", description: "true to replace every match instead of requiring exactly one." },
      },
      required: ["path", "old_text", "new_text"],
      additionalProperties: false,
    },
  },
  {
    name: "search_text",
    description: "Search a file or folder on this computer for a literal pattern, or a regular expression with regex: true. Answers with path:line: excerpt for each matching line (case-insensitive unless case_sensitive is true). Folder searches recurse in name order and skip links, .git, node_modules, .venv, __pycache__, dist, build, target, files over 2 MB and binary files.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text to look for, or a regular expression with regex: true." },
        path: { type: "string", description: "Full path of the file or folder to search." },
        regex: { type: "boolean", description: "true to treat pattern as a regular expression." },
        case_sensitive: { type: "boolean", description: "true to match case; false (default) ignores it." },
        file_glob: { type: "string", description: "Folder search only: file names to read, like *.ts, src/*.py, *.{ts,tsx} or **/*.js. A pattern without / matches at any depth." },
        max_matches: { type: "integer", minimum: 1, maximum: 150, description: "Most matching lines to return (default 50, from 1 to 150)." },
      },
      required: ["pattern", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "make_folder",
    description: "Make a folder, and any missing folders above it, on this computer.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Full path of the folder." } }, required: ["path"], additionalProperties: false },
  },
] as const satisfies ReadonlyArray<{ name: ComputerFileTool; description: string; inputSchema: object }>;

export const HOST_FILE_TOOL_NAMES: ReadonlySet<string> = new Set(HOST_FILE_TOOLS.map((tool) => tool.name));

type Result = { content: Array<{ type: "text"; text: string }>; isError?: true };
const said = (text: string): Result => ({ content: [{ type: "text", text }] });
const refused = (text: string): Result => ({ ...said(text), isError: true });

class Mistake extends Error {}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fullPath(home: string, raw: unknown): string {
  if (typeof raw !== "string" || !raw) throw new Mistake("Give the full path.");
  const text = raw === "~" || /^~[\\/]/.test(raw) ? home + raw.slice(1) : raw;
  if (!path.isAbsolute(text)) throw new Mistake(`Give a full path, like ${path.join(home, "Documents", "notes.txt")}.`);
  return path.resolve(text);
}

function wanted(value: unknown): "utf8" | "base64" {
  if (value === undefined || value === "utf8") return "utf8";
  if (value === "base64") return "base64";
  throw new Mistake('encoding is "utf8" or "base64".');
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function splitLines(text: string): string[] {
  const lines = text === "" ? [] : text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Cuts text to fewer than `most` UTF-16 units without leaving half a surrogate pair at the end. */
function clip(text: string, most: number): string {
  if (text.length <= most) return text;
  const cut = most - 1;
  return text.slice(0, isHighSurrogate(text.charCodeAt(cut - 1)) ? cut - 1 : cut);
}

/** At most HOST_FILE_SEARCH_EXCERPT units around a match, marking what was cut and never splitting a surrogate pair. */
function excerpt(line: string, at: number): string {
  const most = HOST_FILE_SEARCH_EXCERPT;
  if (line.length <= most) return line;
  const room = most - 2;
  let start = Math.max(0, Math.min(at - 80, line.length - room));
  if (start > 0 && isLowSurrogate(line.charCodeAt(start))) start += 1;
  let end = Math.min(line.length, start + room);
  if (end < line.length && isLowSurrogate(line.charCodeAt(end))) end -= 1;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

async function listFiles(home: string, args: Record<string, unknown>): Promise<Result> {
  const target = await fs.realpath(args.path === undefined || args.path === "" ? home : fullPath(home, args.path));
  const entries = await fs.readdir(target, { withFileTypes: true });
  const lines: string[] = [];
  for (const entry of entries.slice(0, LISTED)) {
    if (entry.isSymbolicLink()) lines.push(`link    ${entry.name}`);
    else if (entry.isDirectory()) lines.push(`folder  ${entry.name}`);
    else {
      const stat = await fs.lstat(path.join(target, entry.name)).catch(() => null);
      lines.push(`file    ${entry.name}${stat ? ` (${sizeText(stat.size)})` : ""}`);
    }
  }
  const more = entries.length > LISTED ? `\n…and ${entries.length - LISTED} more` : "";
  return said(`${target}\n${lines.join("\n") || "(empty)"}${more}`);
}

/** start_line/end_line, or null when neither was given (the plain whole-file read). */
function lineRange(args: Record<string, unknown>): { from: number; to: number } | null {
  if (args.start_line === undefined && args.end_line === undefined) return null;
  const line = (value: unknown, name: string): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Mistake(`${name} is a line number from 1 up.`);
    return value;
  };
  const from = args.start_line === undefined ? 1 : line(args.start_line, "start_line");
  const to = args.end_line === undefined ? from + 199 : line(args.end_line, "end_line");
  if (to < from) throw new Mistake(`end_line (${to}) is before start_line (${from}).`);
  return { from, to };
}

/** Base64 would carry a credential in a text file past every masking of text, and a model can decode it. */
function holdsCredentialAsText(data: Buffer): boolean {
  const text = data.toString("utf8");
  return Buffer.from(text, "utf8").equals(data) && redactSecretsInText(text) !== text;
}

async function readFile(home: string, args: Record<string, unknown>): Promise<Result> {
  const as = wanted(args.encoding);
  const range = lineRange(args);
  if (range && as === "base64") throw new Mistake("start_line and end_line read text only: leave encoding at utf8.");
  const target = await fs.realpath(fullPath(home, args.path));
  const stat = await fs.stat(target);
  if (stat.isDirectory()) return refused(`${target} is a folder: list it with list_files.`);
  // A pipe or device could block the turn forever.
  if (!stat.isFile()) return refused(`${target} is not an ordinary file.`);
  if (stat.size > HOST_FILE_READ_LIMIT) return refused(`${target} is ${sizeText(stat.size)}; files up to 10 MB can be read.`);
  const data = await fs.readFile(target);
  if (!range) {
    const text = as === "base64" ? data.toString("base64") : data.toString("utf8");
    if (as === "utf8" && !Buffer.from(text, "utf8").equals(data)) return refused(`${target} is not plain text. Read it with encoding base64.`);
    if (as === "base64" && holdsCredentialAsText(data)) return refused(`${target} holds a key or password. Read it with encoding utf8: those parts are hidden there.`);
    return said(`${target} (${sizeText(data.length)}):\n${as === "utf8" ? redactSecretsKeepingLines(text) : text}`);
  }
  const decoded = data.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(data)) return refused(`${target} is not plain text. Read it with encoding base64.`);
  // A leading UTF-8 BOM is a valid byte-order mark, not binary data; leave it out of the first displayed line.
  const text = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  const lines = splitLines(redactSecretsKeepingLines(text));
  const total = lines.length;
  if (total === 0) return said(`${target} (lines 1-0 of 0):\n(empty file)`);
  if (range.from > total) return said(`${target} (lines ${total + 1}-${total} of ${total}):\n(end of file: the file has ${total} line${total === 1 ? "" : "s"})`);
  const askedTo = Math.min(range.to, range.from + HOST_FILE_READ_LINES - 1);
  const rows: string[] = [];
  let used = 0;
  let last = range.from - 1;
  for (let number = range.from; number <= Math.min(askedTo, total); number++) {
    const raw = lines[number - 1]!;
    const shown = raw.length > LINE_CHARS ? `${clip(raw, LINE_CHARS)}… [line truncated: ${raw.length} characters]` : raw;
    const row = `L${number}: ${shown}`;
    if (rows.length && used + row.length + 1 > PAGE_CHARS) break;
    rows.push(row);
    used += row.length + 1;
    last = number;
  }
  const more = last < total;
  return said(`${target} (lines ${range.from}-${last} of ${total}${more ? `; next start_line: ${last + 1}` : ""}):\n${rows.join("\n")}`);
}

const alreadyThere = (target: string) => new Mistake(`${target} already exists. To replace it, call write_file again with overwrite: true.`);

/** Writes data to a temp file beside target, then puts it at target: a reader sees the whole old file or the whole new
 * one. With a mode (an existing file), the temp copy keeps it. A failure removes the temp file. `beforeRename` runs
 * after the temp file is flushed and before the rename, so a caller can refuse to replace a file that changed meanwhile. */
async function swapFile(target: string, data: Buffer, mode: number | null, replace: boolean, beforeRename?: () => Promise<void>): Promise<void> {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(temp, data, { flag: "wx", flush: true, ...(mode !== null ? { mode } : {}) });
    if (mode !== null && process.platform !== "win32") await fs.chmod(temp, mode);
    if (beforeRename) await beforeRename();
    if (replace) await renameWithRetry(temp, target);
    else await placeNew(temp, target);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

async function writeFile(home: string, args: Record<string, unknown>): Promise<Result> {
  const as = wanted(args.encoding);
  if (typeof args.content !== "string") throw new Mistake("Give the file's content.");
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new Mistake("overwrite is true or false.");
  const data = Buffer.from(args.content, as);
  if (data.length > HOST_FILE_WRITE_LIMIT) throw new Mistake("Files up to 25 MB can be saved.");
  const asked = fullPath(home, args.path);
  await fs.mkdir(path.dirname(asked), { recursive: true });
  const named = path.join(await fs.realpath(path.dirname(asked)), path.basename(asked));
  const namedStat = await fs.lstat(named).catch(() => null);
  let danglingLink = false;
  const existing = namedStat?.isSymbolicLink()
    ? await fs.stat(named).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        danglingLink = true;
        return null;
      })
    : namedStat;
  if (existing?.isDirectory()) throw new Mistake(`${named} is a folder. Give a file name inside it.`);
  if ((existing || danglingLink) && args.overwrite !== true) throw alreadyThere(named);
  // A link is followed: the file it points at is the one replaced. A dangling link points at nothing, so the link itself is.
  const target = existing ? await fs.realpath(named) : named;
  // A temp file beside it, then a rename: a reader sees the whole old file or the whole new one.
  await swapFile(target, data, existing ? existing.mode & 0o777 : null, Boolean(existing || danglingLink));
  return said(`Saved ${sizeText(data.length)} to ${target}${existing || danglingLink ? " (replaced the file that was there)" : ""}.`);
}

/** A finished temp file put at a path nothing may hold yet: a link fails if anything got there meanwhile, and where a
 * folder takes no links (FAT, some cloud folders) a copy that fails the same way. The temp file goes either way. */
export async function placeNew(temp: string, target: string, link: (from: string, to: string) => Promise<void> = fs.link): Promise<void> {
  try {
    try {
      await link(temp, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw alreadyThere(target);
      if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL", "EMLINK"].includes(code ?? "")) throw error;
      await fs.copyFile(temp, target, constants.COPYFILE_EXCL).catch((copyError: NodeJS.ErrnoException) => {
        throw copyError.code === "EEXIST" ? alreadyThere(target) : copyError;
      });
    }
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

/** Windows refuses a rename onto a file an indexer, antivirus or sync client holds for a moment. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (const wait of [0, 50, 150, 400, 1000]) {
    if (wait) await new Promise((settle) => setTimeout(settle, wait));
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || wait === 1000) throw error;
    }
  }
}

/** The newline most used in text; LF when it has none to go by. */
function dominantEol(text: string): "\n" | "\r\n" {
  let crlf = 0;
  let lf = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
    if (at > 0 && text.charCodeAt(at - 1) === 13) crlf += 1;
    else lf += 1;
  }
  return crlf > 0 && crlf >= lf ? "\r\n" : "\n";
}

/** A found passage: UTF-16 offsets in the file body. */
interface Passage {
  at: number;
  end: number;
}

/** Walks forward through text counting lines exactly as splitLines splits them: CRLF, LF and a lone CR each end a line. */
class LineNumbers {
  private at = 0;
  private line = 1;
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  /** The 1-based line holding the character at `index`; calls must give non-decreasing indexes. */
  atIndex(index: number): number {
    while (this.at < index) {
      const code = this.text.charCodeAt(this.at);
      if (code === 13) {
        this.at += this.text.charCodeAt(this.at + 1) === 10 ? 2 : 1;
        this.line += 1;
      } else {
        this.at += 1;
        if (code === 10) this.line += 1;
      }
    }
    return this.line;
  }
}

/** Reports every match of `normalizedOld` in `body` in one linear-time KMP pass; each LF in the pattern matches LF or
 * CRLF in body. With `overlap` true matches may overlap (count every place); otherwise the next match starts after the
 * previous one. Memory stays constant: the match callback runs as each hit is found. No RegExp. */
function scanPassages(body: string, normalizedOld: string, overlap: boolean, onMatch: (at: number, end: number) => void): void {
  const m = normalizedOld.length;
  if (m === 0) return;
  const lps = new Int32Array(m);
  for (let at = 1, matched = 0; at < m; at++) {
    while (matched > 0 && normalizedOld.charCodeAt(at) !== normalizedOld.charCodeAt(matched)) matched = lps[matched - 1]!;
    if (normalizedOld.charCodeAt(at) === normalizedOld.charCodeAt(matched)) matched += 1;
    lps[at] = matched;
  }
  // A logical token is one UTF-16 unit, or two for CRLF. Only multi-line patterns need each token's original start.
  const starts = normalizedOld.includes("\n") ? new Int32Array(m) : null;
  let matched = 0;
  let token = 0;
  for (let at = 0; at < body.length; token++) {
    let ch: number;
    let next: number;
    if (body.charCodeAt(at) === 13 && body.charCodeAt(at + 1) === 10) {
      ch = 10;
      next = at + 2;
    } else {
      ch = body.charCodeAt(at);
      next = at + 1;
    }
    if (starts) starts[token % m] = at;
    while (matched > 0 && normalizedOld.charCodeAt(matched) !== ch) matched = lps[matched - 1]!;
    if (normalizedOld.charCodeAt(matched) === ch) matched += 1;
    if (matched === m) {
      const foundAt = starts ? starts[(token - m + 1) % m]! : next - m;
      onMatch(foundAt, next);
      matched = overlap ? lps[matched - 1]! : 0;
    }
    at = next;
  }
}

/** UTF-8 bytes that `text.slice(from, to)` encodes to; the text is already known to be well-formed UTF-8. */
function utf8BytesBetween(text: string, from: number, to: number): number {
  let bytes = 0;
  for (let at = from; at < to; at++) {
    const code = text.charCodeAt(at);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (isHighSurrogate(code) && at + 1 < to && isLowSurrogate(text.charCodeAt(at + 1))) {
      bytes += 4;
      at += 1;
    } else bytes += 3;
  }
  return bytes;
}

async function editFile(home: string, args: Record<string, unknown>): Promise<Result> {
  if (typeof args.old_text !== "string" || !args.old_text) throw new Mistake("Give old_text: the exact text to replace.");
  if (typeof args.new_text !== "string") throw new Mistake("Give new_text: the text to put in its place (it may be empty).");
  if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") throw new Mistake("replace_all is true or false.");
  const target = await fs.realpath(fullPath(home, args.path));
  const stat = await fs.stat(target);
  if (stat.isDirectory()) return refused(`${target} is a folder: edit a file inside it.`);
  if (!stat.isFile()) return refused(`${target} is not an ordinary file.`);
  if (stat.size > HOST_FILE_READ_LIMIT) return refused(`${target} is ${sizeText(stat.size)}; files up to 10 MB can be edited.`);
  const data = await fs.readFile(target);
  const text = data.toString("utf8");
  // A NUL byte is binary even when the bytes happen to survive a UTF-8 round trip.
  if (data.includes(0) || !Buffer.from(text, "utf8").equals(data)) return refused(`${target} is not plain text. edit_file changes UTF-8 text files only.`);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? text.slice(1) : text;
  // Each newline in old_text finds LF or CRLF, so LF from a tool matches a CRLF file and the other way round.
  const normalizedOld = args.old_text.replace(/\r\n/g, "\n");
  const replaceAll = args.replace_all === true;
  const lines = new LineNumbers(body);
  let count = 0;
  let firstAt = -1;
  let firstEnd = -1;
  const sampleLines: number[] = [];
  let matchedUtf8Bytes = 0;
  scanPassages(body, normalizedOld, !replaceAll, (at, end) => {
    if (firstAt < 0) {
      firstAt = at;
      firstEnd = end;
    }
    count += 1;
    if (sampleLines.length < 10) sampleLines.push(lines.atIndex(at));
    if (replaceAll) matchedUtf8Bytes += utf8BytesBetween(body, at, end);
  });
  if (firstAt < 0) throw new Mistake(`old_text was not found in ${target}. Read the file again and copy the passage exactly.`);
  const first: Passage = { at: firstAt, end: firstEnd };
  if (count > 1 && !replaceAll) {
    const rest = count > sampleLines.length ? `, and ${count - sampleLines.length} more` : "";
    throw new Mistake(`old_text matches ${count} places in ${target} (lines ${sampleLines.join(", ")}${rest}). Give more of the surrounding text so it matches once, or pass replace_all: true.`);
  }
  // Literal slices, never a replacement string's $ patterns; new text takes the newline the file already uses.
  const insert = args.new_text.replace(/\r\n/g, "\n").replace(/\n/g, dominantEol(body));
  const removedUtf8Bytes = replaceAll ? matchedUtf8Bytes : utf8BytesBetween(body, first.at, first.end);
  const insertUtf8Bytes = Buffer.byteLength(insert, "utf8");
  // data includes the BOM and the matches were measured on the body without it, so this is the exact output size.
  const projectedBytes = data.length - removedUtf8Bytes + count * insertUtf8Bytes;
  if (projectedBytes > HOST_FILE_WRITE_LIMIT) throw new Mistake("Files up to 25 MB can be saved.");
  let changed: string;
  if (!replaceAll) {
    changed = bom + body.slice(0, first.at) + insert + body.slice(first.end);
  } else {
    // Second streaming pass: no span list is kept, and pieces are flushed in batches so a file with many matches stays small.
    changed = bom;
    let pieces: string[] = [];
    let from = 0;
    scanPassages(body, normalizedOld, false, (at, end) => {
      pieces.push(body.slice(from, at), insert);
      from = end;
      if (pieces.length >= 1024) {
        changed += pieces.join("");
        pieces = [];
      }
    });
    pieces.push(body.slice(from));
    changed += pieces.join("");
  }
  const result = Buffer.from(changed, "utf8");
  if (result.length > HOST_FILE_WRITE_LIMIT) throw new Mistake("Files up to 25 MB can be saved.");
  await swapFile(target, result, stat.mode & 0o777, true, async () => {
    const latest = await fs.stat(target);
    if (latest.size !== stat.size || latest.mtimeMs !== stat.mtimeMs || (process.platform !== "win32" && (latest.ino !== stat.ino || latest.dev !== stat.dev))) {
      throw new Mistake(`${target} changed while edit_file was running; read it again and retry.`);
    }
  });
  return said(`Edited ${target}: replaced ${count} occurrence${count === 1 ? "" : "s"} (${sizeText(data.length)} → ${sizeText(result.length)}).`);
}

/** {a,b} choices in a file_glob, up to a few dozen. */
function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  let depth = 0;
  let close = -1;
  for (let at = open; at < glob.length; at++) {
    if (glob[at] === "{") depth += 1;
    else if (glob[at] === "}" && --depth === 0) { close = at; break; }
  }
  if (close < 0) return [glob];
  const body = glob.slice(open + 1, close);
  const choices: string[] = [];
  let start = 0;
  depth = 0;
  for (let at = 0; at < body.length; at++) {
    if (body[at] === "{") depth += 1;
    else if (body[at] === "}") depth -= 1;
    else if (body[at] === "," && depth === 0) { choices.push(body.slice(start, at)); start = at + 1; }
  }
  choices.push(body.slice(start));
  const head = glob.slice(0, open);
  const tail = glob.slice(close + 1);
  const out: string[] = [];
  for (const choice of choices) {
    for (const expanded of expandBraces(head + choice + tail)) {
      out.push(expanded);
      if (out.length > 64) return out;
    }
  }
  return out;
}

/** One glob name segment against one path segment: * matches any run of characters, ? one, both inside the segment. */
function segmentMatches(pattern: string, name: string): boolean {
  let previous = new Uint8Array(name.length + 1);
  previous[0] = 1;
  for (let index = 0; index < pattern.length; index++) {
    const current = new Uint8Array(name.length + 1);
    const char = pattern[index]!;
    if (char === "*") {
      current[0] = previous[0]!;
      for (let at = 1; at <= name.length; at++) current[at] = previous[at]! | current[at - 1]!;
    } else {
      for (let at = 1; at <= name.length; at++) current[at] = previous[at - 1] && (char === "?" || char === name[at - 1]) ? 1 : 0;
    }
    previous = current;
  }
  return previous[name.length] === 1;
}

/** Glob path segments against "/"-separated path segments: a whole `**` segment spans zero or more folders. */
function segmentsMatch(pattern: readonly string[], pathParts: readonly string[]): boolean {
  let previous = new Uint8Array(pathParts.length + 1);
  previous[0] = 1;
  for (const segment of pattern) {
    const current = new Uint8Array(pathParts.length + 1);
    if (segment === "**") {
      let any = false;
      for (let at = 0; at <= pathParts.length; at++) {
        any = any || previous[at] === 1;
        current[at] = any ? 1 : 0;
      }
    } else {
      for (let at = 1; at <= pathParts.length; at++) current[at] = previous[at - 1] && segmentMatches(segment, pathParts[at - 1]!) ? 1 : 0;
    }
    previous = current;
  }
  return previous[pathParts.length] === 1;
}

/** A file_glob as a test on "/"-separated relative paths: * and ? stay in one name, ** spans folders, {a,b} picks either.
 * Pure dynamic programming, never a RegExp, so a crafted pattern cannot backtrack exponentially. */
export function compileGlob(raw: unknown): (relative: string) => boolean {
  if (typeof raw !== "string" || !raw.trim()) throw new Mistake("file_glob is a pattern like *.ts or src/*.py.");
  const glob = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const alternatives = expandBraces(glob);
  if (alternatives.length > 64) throw new Mistake("file_glob has too many {a,b} choices.");
  const compiled = alternatives.map((alternative) => ({ anywhere: !alternative.includes("/"), segments: alternative.split("/") }));
  return (relative) => {
    const base = relative.slice(relative.lastIndexOf("/") + 1);
    return compiled.some(({ anywhere, segments }) => segmentsMatch(segments, (anywhere ? base : relative).split("/")));
  };
}

interface SearchFile {
  file: string;
  shown: string;
}

interface SearchCap {
  reason: "files" | "entries";
  limit: number;
}

/** Regular files under root, relative names in "/" form, visited depth-first with each folder's names in ascending order;
 * links and the usual build/VCS folders are left out, while a plain file that happens to share such a name is kept.
 * Stops after `fileLimit` matching files or after examining `entryLimit` entries (so a glob that matches little cannot
 * scan an unbounded tree). */
async function collectSearchFiles(root: string, keep: (relative: string) => boolean, fileLimit: number, entryLimit: number): Promise<{ files: SearchFile[]; capped: SearchCap | null }> {
  const found: SearchFile[] = [];
  let examined = 0;
  let capped: SearchCap | null = null;
  const visit = async (dir: string, prefix: string): Promise<boolean> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === root) throw error;
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      examined += 1;
      if (examined > entryLimit) {
        capped = { reason: "entries", limit: entryLimit };
        return true;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const shown = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SEARCH_SKIP.has(entry.name)) continue;
        // Re-check just before descending: the entry could have been replaced by a link after readdir.
        const dirInfo = await fs.lstat(full).catch(() => null);
        if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
        if (await visit(full, shown)) return true;
        continue;
      }
      if (!entry.isFile()) {
        const info = await fs.lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
      }
      if (!keep(shown)) continue;
      if (found.length >= fileLimit) {
        capped = { reason: "files", limit: fileLimit };
        return true;
      }
      found.push({ file: full, shown });
    }
    return false;
  };
  await visit(root, "");
  found.sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  return { files: found, capped };
}

const REGEX_TIMED_OUT = "Regular expression search timed out; simplify pattern or narrow the search.";

function regexTimedOut(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || (typeof message === "string" && /timed out/i.test(message));
}

/** ECMA-262 1-to-1 Canonicalize for non-Unicode case-insensitive literal matching: every UTF-16 code unit maps to
 * exactly one code unit, so match offsets never drift (Greek sigma folds together, Turkish İ keeps its length). */
function foldCase(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code < 128) {
      out += code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : text[at]!;
    } else {
      const upper = text[at]!.toUpperCase();
      out += upper.length === 1 && upper.charCodeAt(0) >= 128 ? upper : text[at]!;
    }
  }
  return out;
}

/** Searches a file or folder. `fileLimit` and `entryLimit` are exposed so tests can exercise the folder caps without
 * making 20,000 files. */
export async function searchText(
  home: string,
  args: Record<string, unknown>,
  fileLimit: number = HOST_FILE_SEARCH_FILES,
  entryLimit: number = fileLimit * 10,
): Promise<Result> {
  if (typeof args.pattern !== "string" || !args.pattern) throw new Mistake("Give pattern: the text to look for.");
  if (args.regex !== undefined && typeof args.regex !== "boolean") throw new Mistake("regex is true or false.");
  if (args.case_sensitive !== undefined && typeof args.case_sensitive !== "boolean") throw new Mistake("case_sensitive is true or false.");
  const keep = args.file_glob === undefined ? null : compileGlob(args.file_glob);
  let most = HOST_FILE_SEARCH_DEFAULT_MATCHES;
  if (args.max_matches !== undefined) {
    if (typeof args.max_matches !== "number" || !Number.isInteger(args.max_matches) || args.max_matches < 1 || args.max_matches > HOST_FILE_SEARCH_MAX_MATCHES) {
      throw new Mistake(`max_matches is a whole number from 1 to ${HOST_FILE_SEARCH_MAX_MATCHES}.`);
    }
    most = args.max_matches;
  }
  const pattern = args.pattern;
  const caseSensitive = args.case_sensitive === true;
  const literal = args.regex !== true;
  let finder: RegExp | null = null;
  if (!literal) {
    try {
      finder = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (error) {
      throw new Mistake(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Literal searches compare with indexOf, so a literal pattern is never treated as a regular expression.
  const needle = literal && !caseSensitive ? foldCase(pattern) : pattern;
  const target = await fs.realpath(fullPath(home, args.path));
  const stat = await fs.stat(target);
  const single = stat.isFile();
  if (!single && !stat.isDirectory()) return refused(`${target} is not an ordinary file or folder.`);
  if (single && stat.size > HOST_FILE_SEARCH_FILE_LIMIT) return refused(`${target} is ${sizeText(stat.size)}; files up to 2 MB can be searched.`);
  const collected = single
    ? { files: [{ file: target, shown: path.basename(target) }], capped: null }
    : await collectSearchFiles(target, keep ?? (() => true), fileLimit, entryLimit);
  const files = collected.files;
  const capped = collected.capped;
  // A regular expression can backtrack catastrophically, so it runs in its own V8 context under one hard search budget.
  // Only time the regex actually spends scanning lines counts; file stat/read time never eats the budget.
  let runRegex: ((fileLines: string[], limit: number) => Array<{ index: number; at: number }>) | null = null;
  if (finder) {
    let spent = 0;
    const globals = { lines: [] as string[], re: finder, out: [] as Array<{ index: number; at: number }>, limit: 0 };
    createContext(globals);
    const script = new Script(`{
      for (let index = 0; index < lines.length && out.length < limit; index++) {
        const at = lines[index].search(re);
        if (at >= 0) out.push({ index: index, at: at });
      }
    }`);
    runRegex = (fileLines, limit) => {
      if (spent >= HOST_FILE_SEARCH_REGEX_TIMEOUT_MS) throw new Mistake(REGEX_TIMED_OUT);
      globals.lines = fileLines;
      globals.out = [];
      globals.limit = limit;
      const started = Date.now();
      try {
        script.runInContext(globals, { timeout: Math.max(1, HOST_FILE_SEARCH_REGEX_TIMEOUT_MS - spent) });
      } catch (error) {
        if (regexTimedOut(error)) throw new Mistake(REGEX_TIMED_OUT);
        throw error;
      } finally {
        spent += Date.now() - started;
      }
      return globals.out;
    };
  }
  const matching = (fileLines: string[], limit: number): Array<{ index: number; at: number }> => {
    if (runRegex) return runRegex(fileLines, limit);
    const found: Array<{ index: number; at: number }> = [];
    for (let index = 0; index < fileLines.length && found.length < limit; index++) {
      const at = caseSensitive ? fileLines[index]!.indexOf(pattern) : foldCase(fileLines[index]!).indexOf(needle);
      if (at >= 0) found.push({ index, at });
    }
    return found;
  };
  const rows: string[] = [];
  let chars = 0;
  let stop: "matches" | "output" | null = null;
  const addRow = (shown: string, line: string, lineNumber: number, at: number): "matches" | "output" | null => {
    if (rows.length >= most) return "matches";
    const row = `${shown}:${lineNumber}: ${excerpt(line, at)}`;
    if (rows.length && chars + row.length + 1 > HOST_FILE_SEARCH_CHARS) return "output";
    rows.push(row);
    chars += row.length + 1;
    return null;
  };
  scan: for (const { file, shown } of files) {
    // Folder entries were collected earlier; lstat again so a path swapped for a link is never followed.
    const info = single ? stat : await fs.lstat(file).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size > HOST_FILE_SEARCH_FILE_LIMIT) continue;
    let data: Buffer;
    try {
      data = await fs.readFile(file);
    } catch (error) {
      if (single) throw error;
      continue;
    }
    if (data.length > HOST_FILE_SEARCH_FILE_LIMIT || data.includes(0)) continue;
    let text = data.toString("utf8");
    if (text.startsWith("\uFEFF")) text = text.slice(1);
    // Masking costs far more than matching, so only a file with a match is masked. The masked text is then matched
    // again: a match that shows only in the original would tell a bot what is in the part hidden from it.
    if (!matching(splitLines(text), 1).length) continue;
    const lines = splitLines(redactSecretsKeepingLines(text));
    for (const match of matching(lines, most - rows.length + 1)) {
      const full = addRow(shown, lines[match.index]!, match.index + 1, match.at);
      if (full) { stop = full; break scan; }
    }
  }
  const capNote = capped ? (capped.reason === "files" ? `(stopped after ${capped.limit} files)` : `(stopped after examining ${capped.limit} entries)`) : "";
  if (!rows.length) return said(`${target}\n(no matches)${capped ? ` ${capNote}` : ""}`);
  const notes: string[] = [];
  if (stop === "matches") notes.push(`(showing the first ${rows.length} matching lines; raise max_matches or narrow the search for more)`);
  if (stop === "output") notes.push(`(stopped at ${chars} characters after ${rows.length} matching lines; narrow the search or use a smaller file_glob)`);
  if (capped) notes.push(capNote);
  const counted = `${rows.length} match${rows.length === 1 ? "" : "es"}`;
  const head = stop !== null ? `${counted} shown, more exist` : capped ? `${counted} shown, more files were not searched` : counted;
  return said(`${target} (${head}):\n${rows.join("\n")}${notes.length ? `\n${notes.join("\n")}` : ""}`);
}

async function makeFolder(home: string, args: Record<string, unknown>): Promise<Result> {
  const asked = fullPath(home, args.path);
  const existing = await fs.stat(asked).catch(() => null);
  if (existing && !existing.isDirectory()) return refused(`${asked} is a file, not a folder.`);
  await fs.mkdir(asked, { recursive: true });
  const target = await fs.realpath(asked);
  return said(existing ? `${target} is already there.` : `Made the folder ${target}.`);
}

const RUN = {
  list_files: listFiles,
  read_file: readFile,
  write_file: writeFile,
  edit_file: editFile,
  search_text: searchText,
  make_folder: makeFolder,
} as const satisfies Record<ComputerFileTool, (home: string, args: Record<string, unknown>) => Promise<Result>>;

/** The bridge's relay for these tools: null for any other call. Failures come back as the OS worded them. */
export function hostFileRelay(home: string): (call: ToolCall) => Promise<Result> | null {
  return (call) => {
    if (!HOST_FILE_TOOL_NAMES.has(call.name)) return null;
    return RUN[call.name as keyof typeof RUN](home, call.arguments)
      .catch((error: unknown) => refused(error instanceof Error ? error.message : String(error)));
  };
}
