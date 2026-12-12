// A bot reading its own files never needs the person: its standing instructions (SOUL.md), its skills with every
// revision, its memory and its conversation folders are its own, and an unattended run that waits for an approval to
// read them only stalls. The files the person attached to this conversation are the bot's to read too, each by its own
// path. Only plain reads count: one of the reading commands below made of plain words alone, a look inside an archive
// that writes nothing, or a read tool's own paths, with every path inside the bot's own folders, or exactly one of the
// conversation's uploads, once every link is followed.
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Commands that only read the files they name, with the flags that keep them that way: none that follows links out
 * (grep -R, rg -L), runs a program (rg --pre), follows a file forever (tail -f) or writes (sed -i). */
const READERS: Record<string, { flags: RegExp; valued?: RegExp; pattern?: boolean; script?: RegExp }> = {
  cat: { flags: /^-[nbsvAET]+$/ },
  head: { flags: /^-(?:[nqv]+|\d+)$/, valued: /^-[nc]$/ },
  tail: { flags: /^-(?:[nqv]+|\d+)$/, valued: /^-[nc]$/ },
  wc: { flags: /^-[lwcmL]+$/ },
  ls: { flags: /^-[laAhRt1SrdFpG]+$/ },
  nl: { flags: /^-[ba]+$/ },
  stat: { flags: /^-L$/ },
  grep: { flags: /^-(?:[nilcrvwxHhEFsoq]+|-color=never)$/, valued: /^-[ABCm]$/, pattern: true },
  rg: { flags: /^-(?:[nilcvwxHhFsS]+|-no-heading|-color=never)$/, valued: /^-[ABCmg]$/, pattern: true },
  sed: { flags: /^-n$/, script: /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/ },
};

/** One plain word: letters, digits and the punctuation of paths and numbers, or a whole quoted string the shell expands
 * nothing in, each ending at a space or the end. No glob, variable, substitution, redirection, pipe or second command can
 * be one. */
const WORD = /[ \t]*(?:'([^']*)'|"([^"$`\\!]*)"|([\w./~+@%:,=-]+))(?=[ \t]|$)/y;

function words(command: string): string[] | null {
  if (/[\0\r\n]/.test(command)) return null;
  const text = command.trim(), out: string[] = [];
  for (let index = 0; index < text.length;) {
    WORD.lastIndex = index;
    const found = WORD.exec(text);
    if (!found) return null;
    // A bare word with a ~ anywhere (bash expands one after an =, as in foo=~/x) or starting with = (zsh's =cmd) is the
    // shell's to expand, to a home, the folder it was in before or a command's own path, none of which is checked here.
    if (found[3] !== undefined && (found[3].includes("~") || found[3].startsWith("="))) return null;
    out.push(found[1] ?? found[2] ?? found[3]!);
    index = WORD.lastIndex;
  }
  return out.length ? out : null;
}

/** The paths a shell command reads when it is one of the plain readers, or null when it might do anything else. */
export function readOnlyPaths(command: string): string[] | null {
  const parts = words(command);
  if (!parts) return null;
  const [name, ...rest] = parts;
  const reader = READERS[name!];
  if (!reader) return null;
  const paths: string[] = [];
  let patternTaken = !reader.pattern, scriptTaken = !reader.script, endOfFlags = false;
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index]!;
    if (!endOfFlags && word === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && word.startsWith("-") && word !== "-") {
      if (reader.valued?.test(word)) { if (++index >= rest.length) return null; continue; }
      if (!reader.flags.test(word)) return null;
      continue;
    }
    if (!scriptTaken) { if (!reader.script!.test(word)) return null; scriptTaken = true; continue; }
    if (!patternTaken) { patternTaken = true; continue; }
    if (word === "-") return null;
    paths.push(word);
  }
  return scriptTaken && patternTaken && paths.length ? paths : null;
}

/** Unzip and zipinfo listing an archive, or writing a member to the output: never extracting to disk, never a
 * second archive or an option after the archive (unzip's -d and -x come there). No tar: GNU tar opens an archive
 * named host:path on another machine. */
const ARCHIVE_LOOKS: Record<string, { flags: RegExp; mode?: RegExp }> = {
  unzip: { flags: /^-(?:[lvtpq]+|Z[12lmsht]*)$/, mode: /[lvtpZ]/ },
  zipinfo: { flags: /^-[12lsmhtTvz]+$/ },
};

/** The archive a command only looks inside, as a one-path list, or null when it might write or do anything else. */
export function archiveReadPaths(command: string): string[] | null {
  const parts = words(command);
  if (!parts) return null;
  const [name, ...rest] = parts;
  const look = ARCHIVE_LOOKS[name!];
  if (!look) return null;
  let at = 0, modes = "";
  while (at < rest.length && rest[at]!.startsWith("-")) {
    if (!look.flags.test(rest[at]!)) return null;
    modes += rest[at]!.slice(1);
    at += 1;
  }
  if (look.mode && (modes.match(new RegExp(look.mode.source, "g"))?.length ?? 0) !== 1) return null;
  const archive = rest[at];
  if (!archive || archive === "-" || archive.startsWith("-")) return null;
  // What follows are member names matched inside the archive, never paths on disk.
  if (rest.slice(at + 1).some((member) => member.startsWith("-"))) return null;
  return [archive];
}

/** The name the upload store gives a file (attachments.ts): an id and a short extension. */
const STORED_NAME = /^[A-Za-z0-9-]+\.[A-Za-z0-9]{1,10}$/;

/** The real paths of the uploads a conversation carries: each one its messages name directly in the upload `store`, by a
 * name the store writes, and the conversation's own read-only copy of it in `copies` (a boxed bot's). A path in a message
 * is untrusted text, so no other file, folder or link can become one of these. */
export function carriedUploads(paths: readonly string[], store: string, copies: readonly string[] = []): Set<string> {
  const storeDir = real(store), copyDirs = copies.flatMap((folder) => real(folder) ?? []);
  const found = new Set<string>();
  if (!storeDir) return found;
  for (const path of paths) {
    // realpath folds "a/missing/../b" to "a/b" without looking, so a path with a dot segment is never taken.
    if (!isAbsolute(path) || path.split(/[\\/]/).some((part) => part === "." || part === "..")) continue;
    const name = basename(path), stored = real(path);
    if (!STORED_NAME.test(name) || !stored || stored !== join(storeDir, name) || !isFile(stored)) continue;
    found.add(stored);
    for (const dir of copyDirs) {
      const copy = real(join(dir, name));
      if (copy && dirname(copy) === dir && isFile(copy)) found.add(copy);
    }
  }
  return found;
}

/** The files a read tool's ask names (Claude's Read, Grep, Glob, LS, NotebookRead), or undefined for any other tool or
 * a search that could reach past the path it names. */
export function readToolPaths(tool: unknown, input: unknown): string[] | undefined {
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const fields = input as Record<string, unknown>;
  const path = tool === "Read" ? fields.file_path : tool === "NotebookRead" ? fields.notebook_path
    : tool === "Grep" || tool === "LS" ? fields.path
    : tool === "Glob" && typeof fields.pattern === "string" && !fields.pattern.split(/[\\/]/).includes("..") && !isAbsolute(fields.pattern) ? fields.path
    : undefined;
  return typeof path === "string" && isAbsolute(path) ? [path] : undefined;
}

/** The files an ACP read call names: its locations and the usual path fields of its input. */
export function acpReadPaths(toolCall: { kind?: unknown; locations?: unknown; rawInput?: unknown }): string[] | undefined {
  if (toolCall.kind !== "read") return undefined;
  const input = toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput) ? toolCall.rawInput as Record<string, unknown> : {};
  const located = Array.isArray(toolCall.locations) ? toolCall.locations.map((location) => (location as { path?: unknown })?.path) : [];
  const paths = [...located, input.filePath, input.file_path, input.path].filter((path): path is string => typeof path === "string");
  return paths.length && paths.every((path) => isAbsolute(path)) ? [...new Set(paths)] : undefined;
}

const inside = (path: string, root: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function real(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

/** The bot's own folders and files, as they are on disk: its folder, its conversation folders and its SOUL.md. */
export function ownReadRoots(dataDir: string, botId: string): string[] {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return [];
  return [join(dataDir, "workspaces", botId), join(dataDir, "task-workspaces", botId), join(dataDir, "bots", botId, "SOUL.md")]
    .flatMap((root) => real(root) ?? []);
}

/** Every path exists and, once its links are followed, is inside one of `roots` or is exactly one of `files`. */
export function readsOnly(paths: readonly string[], cwd: string, roots: readonly string[], files: ReadonlySet<string> = new Set()): boolean {
  if (!paths.length || (!roots.length && !files.size)) return false;
  return paths.every((path) => {
    const full = real(resolve(cwd, path));
    return full !== null && (files.has(full) || roots.some((root) => inside(full, root)));
  });
}

/** Whether this ask only reads the bot's own files or `uploads` (carriedUploads): a plain reading command in its shell,
 * a look inside an archive, or a read tool's paths. */
export function readsOwnFiles(
  dataDir: string,
  botId: string,
  ask: { command?: { command: string; cwd: string }; reads?: readonly string[] },
  uploads: ReadonlySet<string> = new Set(),
): boolean {
  const roots = ownReadRoots(dataDir, botId);
  if (ask.reads?.length) return readsOnly(ask.reads, "/", roots, uploads);
  const paths = ask.command ? readOnlyPaths(ask.command.command) ?? archiveReadPaths(ask.command.command) : null;
  return Boolean(paths && ask.command && readsOnly(paths, ask.command.cwd, roots, uploads));
}
