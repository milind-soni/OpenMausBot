// File tools a chat bot gets on this desktop's own computer. The app adds no rules of its own about which paths: the OS
// account decides what can be opened, and the person's approval level (the bridge's gate) decides what is asked.
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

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
const SEARCH_FILES = 20_000;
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
    description: "Replace old_text with new_text in a UTF-8 text file on this computer, up to 10 MB. old_text must match exactly once unless replace_all is true. LF or CRLF works either way round; the file keeps its own line endings, BOM and permissions. Nothing is written when old_text does not match.",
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
] as const;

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

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    return said(`${target} (${sizeText(data.length)}):\n${text}`);
  }
  const decoded = data.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(data)) return refused(`${target} is not plain text. Read it with encoding base64.`);
  // A leading UTF-8 BOM is a valid byte-order mark, not binary data; leave it out of the first displayed line.
  const text = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  const lines = splitLines(text);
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
 * one. With a mode (an existing file), the temp copy keeps it. A failure removes the temp file. */
async function swapFile(target: string, data: Buffer, mode: number | null, replace: boolean): Promise<void> {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(temp, data, { flag: "wx", flush: true, ...(mode !== null ? { mode } : {}) });
    if (mode !== null && process.platform !== "win32") await fs.chmod(temp, mode);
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
  if (!Buffer.from(text, "utf8").equals(data)) return refused(`${target} is not plain text. edit_file changes UTF-8 text files only.`);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? text.slice(1) : text;
  // Each newline in old_text finds LF or CRLF, so LF from a tool matches a CRLF file and the other way round.
  const finder = new RegExp(escapeRegExp(args.old_text.replace(/\r\n/g, "\n")).replace(/\n/g, "\\r?\\n"), "g");
  const places: Array<{ at: number; end: number; line: number }> = [];
  let line = 1;
  let scanned = 0;
  for (const match of body.matchAll(finder)) {
    for (let at = scanned; at < match.index; at++) if (body.charCodeAt(at) === 10) line += 1;
    scanned = match.index;
    places.push({ at: match.index, end: match.index + match[0].length, line });
  }
  if (!places.length) throw new Mistake(`old_text was not found in ${target}. Read the file again and copy the passage exactly.`);
  if (places.length > 1 && args.replace_all !== true) {
    const shown = places.slice(0, 10).map((place) => place.line);
    const rest = places.length > shown.length ? `, and ${places.length - 10} more` : "";
    throw new Mistake(`old_text matches ${places.length} places in ${target} (lines ${shown.join(", ")}${rest}). Give more of the surrounding text so it matches once, or pass replace_all: true.`);
  }
  // Literal slices, never a replacement string's $ patterns; new text takes the newline the file already uses.
  const insert = args.new_text.replace(/\r\n/g, "\n").replace(/\n/g, dominantEol(body));
  let changed = bom;
  let from = 0;
  for (const place of places) {
    changed += body.slice(from, place.at) + insert;
    from = place.end;
  }
  changed += body.slice(from);
  const result = Buffer.from(changed, "utf8");
  if (result.length > HOST_FILE_WRITE_LIMIT) throw new Mistake("Files up to 25 MB can be saved.");
  await swapFile(target, result, stat.mode & 0o777, true);
  return said(`Edited ${target}: replaced ${places.length} occurrence${places.length === 1 ? "" : "s"} (${sizeText(data.length)} → ${sizeText(result.length)}).`);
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

/** A file_glob as a test on "/"-separated relative paths: * and ? stay in one name, ** spans folders, {a,b} picks either. */
function compileGlob(raw: unknown): (relative: string) => boolean {
  if (typeof raw !== "string" || !raw.trim()) throw new Mistake("file_glob is a pattern like *.ts or src/*.py.");
  const glob = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const alternatives = expandBraces(glob);
  if (alternatives.length > 64) throw new Mistake("file_glob has too many {a,b} choices.");
  const compiled = alternatives.map((alternative) => {
    let source = "";
    for (let at = 0; at < alternative.length; at++) {
      const char = alternative[at]!;
      if (char === "*" && alternative[at + 1] === "*") {
        at += 1;
        if (alternative[at + 1] === "/") { at += 1; source += "(?:[^/]+/)*"; }
        else source += ".*";
      } else if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      else source += escapeRegExp(char);
    }
    return { test: new RegExp(`^${source}$`), anywhere: !alternative.includes("/") };
  });
  return (relative) => {
    const base = relative.slice(relative.lastIndexOf("/") + 1);
    return compiled.some(({ test, anywhere }) => test.test(anywhere ? base : relative));
  };
}

interface SearchFile {
  file: string;
  shown: string;
}

/** Regular files under root, relative names in "/" form; links and the usual build/VCS folders are left out. */
async function collectSearchFiles(root: string, keep: (relative: string) => boolean, overLimit: () => void): Promise<SearchFile[]> {
  const found: SearchFile[] = [];
  const pending: Array<{ dir: string; prefix: string }> = [{ dir: root, prefix: "" }];
  outer: while (pending.length) {
    const { dir, prefix } = pending.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === root) throw error;
      continue;
    }
    for (const entry of entries) {
      if (SEARCH_SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const shown = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        pending.push({ dir: full, prefix: shown });
        continue;
      }
      if (!entry.isFile()) {
        const info = await fs.lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
      }
      if (!keep(shown)) continue;
      if (found.length >= SEARCH_FILES) {
        overLimit();
        break outer;
      }
      found.push({ file: full, shown });
    }
  }
  found.sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  return found;
}

async function searchText(home: string, args: Record<string, unknown>): Promise<Result> {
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
  let finder: RegExp;
  try {
    finder = new RegExp(args.regex === true ? args.pattern : escapeRegExp(args.pattern), args.case_sensitive === true ? "" : "i");
  } catch (error) {
    throw new Mistake(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
  }
  const target = await fs.realpath(fullPath(home, args.path));
  const stat = await fs.stat(target);
  const single = stat.isFile();
  if (!single && !stat.isDirectory()) return refused(`${target} is not an ordinary file or folder.`);
  let capped = false;
  const files = single
    ? [{ file: target, shown: path.basename(target) }]
    : await collectSearchFiles(target, keep ?? (() => true), () => { capped = true; });
  const rows: string[] = [];
  let chars = 0;
  let stop: "matches" | "output" | null = null;
  scan: for (const { file, shown } of files) {
    const info = single ? stat : await fs.stat(file).catch(() => null);
    if (!info?.isFile() || info.size > HOST_FILE_SEARCH_FILE_LIMIT) continue;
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
    const lines = splitLines(text);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const match = finder.exec(line);
      if (!match) continue;
      if (rows.length >= most) { stop = "matches"; break scan; }
      const row = `${shown}:${index + 1}: ${excerpt(line, match.index)}`;
      if (rows.length && chars + row.length + 1 > HOST_FILE_SEARCH_CHARS) { stop = "output"; break scan; }
      rows.push(row);
      chars += row.length + 1;
    }
  }
  if (!rows.length) return said(`${target}\n(no matches)${capped ? ` (stopped after ${SEARCH_FILES} files)` : ""}`);
  const notes: string[] = [];
  if (stop === "matches") notes.push(`(showing the first ${rows.length} matching lines; raise max_matches or narrow the search for more)`);
  if (stop === "output") notes.push(`(stopped at ${chars} characters after ${rows.length} matching lines; narrow the search or use a smaller file_glob)`);
  if (capped) notes.push(`(stopped after ${SEARCH_FILES} files)`);
  const head = notes.length ? `${rows.length} match${rows.length === 1 ? "" : "es"} shown, more exist` : `${rows.length} match${rows.length === 1 ? "" : "es"}`;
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
} as const;

/** The bridge's relay for these tools: null for any other call. Failures come back as the OS worded them. */
export function hostFileRelay(home: string): (call: ToolCall) => Promise<Result> | null {
  return (call) => {
    if (!HOST_FILE_TOOL_NAMES.has(call.name)) return null;
    return RUN[call.name as keyof typeof RUN](home, call.arguments)
      .catch((error: unknown) => refused(error instanceof Error ? error.message : String(error)));
  };
}
