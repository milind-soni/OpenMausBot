import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { lstat, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { FILE_EDIT_LIMITS, isHandEditableName, type FileVersion } from "../shared/file-edit.ts";
import { renameWithRetry, writeFileAtomic } from "./atomic.ts";
import { openMessageFile } from "./message-file.ts";
import { clean, recordsBlock } from "./records-block.ts";

const EDITED_NOTE = "Since you last saw them, the person edited these files by hand in the pane beside the chat. Read each one again before you quote it, rely on it or change it.";

type EditError = Error & { status: number; code: string };
const editError = (status: number, code: string, message: string): EditError => Object.assign(new Error(message), { status, code });

interface CurrentFile {
  canonical: string;
  bytes: Buffer;
  sha: string;
  dev: number;
  ino: number;
}

interface VersionLog {
  path: string;
  /** Oldest first. */
  versions: FileVersion[];
}

/** The files the person saved by hand in one conversation that its bot has not been told about yet, by canonical path. */
type Untold = Record<string, { shown: string; at: number }>;
const THREAD = /^[\w-]{1,128}$/;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function decodeText(bytes: Buffer): string {
  try {
    // ignoreBOM keeps a leading byte-order mark in the text, so a save writes it back.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw editError(415, "not_text", "only a UTF-8 text file can be edited here");
  }
}

async function readCurrent(target: string, roots: readonly string[]): Promise<CurrentFile> {
  const file = await openMessageFile(target, roots, FILE_EDIT_LIMITS.bytes);
  try {
    if (!isHandEditableName(file.path)) throw editError(415, "not_editable", "only Markdown, text and HTML files can be edited here");
    const opened = await file.handle.stat();
    const bytes = await file.handle.readFile();
    return { canonical: file.path, bytes, sha: sha256(bytes), dev: opened.dev, ino: opened.ino };
  } finally {
    await file.handle.close().catch(() => undefined);
  }
}

/** Writes the whole new text beside the file, then renames it over the file, so a reader sees the whole old or the whole
 * new file, never an empty or half written one. Only once the file and its folder are proven to be the same ones that
 * were read, so a path swapped meanwhile is never written. */
async function replaceFile(current: CurrentFile, bytes: Buffer): Promise<void> {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const handle = await open(current.canonical, constants.O_RDONLY | noFollow);
  let mode: number;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw editError(409, "file_changed", "the file was replaced while it was being saved");
    }
    mode = opened.mode & 0o777;
  } finally {
    await handle.close();
  }
  const folder = dirname(current.canonical);
  const temp = join(folder, `.${basename(current.canonical)}.${randomUUID()}.tmp`);
  try {
    const staged = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, mode);
    try {
      await staged.writeFile(bytes);
      await staged.datasync();
    } finally {
      await staged.close();
    }
    const still = await lstat(current.canonical);
    if ((await realpath(folder)) !== folder || !still.isFile() || still.dev !== current.dev || still.ino !== current.ino) {
      throw editError(409, "file_changed", "the file was replaced while it was being saved");
    }
    renameWithRetry(temp, current.canonical);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export interface FileEdits {
  open(threadId: string, target: string, roots: readonly string[]): Promise<{ text: string; sha: string; versions: FileVersion[] }>;
  save(input: { threadId: string; target: string; roots: readonly string[]; text: string; base: string; force: boolean }): Promise<{ sha: string; versions: FileVersion[] }>;
  version(threadId: string, target: string, roots: readonly string[], id: string): Promise<{ text: string; version: FileVersion }>;
  /** What the bot is told on the conversation's next send; `deliver` once that send is accepted. */
  untoldBlock(threadId: string): { block: string; deliver(): void } | null;
}

/** Hand edits from the pane beside the chat: each save writes the bot's own file in place and keeps what it replaced,
 * so any earlier version can be seen and saved back. Everything is kept under the conversation's id
 * (`<dir>/<threadId>/…`), so deleting the conversation and a Team Cloud's private backups treat it as that
 * conversation's own. */
export function createFileEdits({ dir, now = Date.now }: { dir: string; now?: () => number }): FileEdits {
  const locks = new Map<string, Promise<unknown>>();

  const threadDir = (threadId: string) => {
    if (!THREAD.test(threadId)) throw editError(400, "bad_thread", "no such conversation");
    return join(dir, threadId);
  };
  const folderOf = (threadId: string, canonical: string) => join(threadDir(threadId), sha256(canonical).slice(0, 32));
  const untoldFile = (threadId: string) => join(threadDir(threadId), "untold.json");

  function readLog(threadId: string, canonical: string): VersionLog {
    try {
      const parsed = JSON.parse(readFileSync(join(folderOf(threadId, canonical), "versions.json"), "utf8")) as Partial<VersionLog>;
      if (parsed.path === canonical && Array.isArray(parsed.versions)) return { path: canonical, versions: parsed.versions };
    } catch { /* no versions yet, or an unreadable log: start again */ }
    return { path: canonical, versions: [] };
  }

  function writeLog(threadId: string, log: VersionLog): void {
    writeFileAtomic(join(folderOf(threadId, log.path), "versions.json"), JSON.stringify(log), { mode: 0o600 });
  }

  function keep(threadId: string, log: VersionLog, by: FileVersion["by"], bytes: Buffer, sha: string): void {
    const folder = folderOf(threadId, log.path);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const version: FileVersion = { id: randomUUID(), at: now(), by, bytes: bytes.length, sha };
    writeFileAtomic(join(folder, `${version.id}.bin`), bytes, { mode: 0o600 });
    log.versions.push(version);
    for (const dropped of log.versions.splice(0, Math.max(0, log.versions.length - FILE_EDIT_LIMITS.versions))) {
      rmSync(join(folder, `${dropped.id}.bin`), { force: true });
    }
  }

  function readUntold(threadId: string): Untold {
    try {
      const parsed = JSON.parse(readFileSync(untoldFile(threadId), "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Untold : {};
    } catch {
      return {};
    }
  }

  function writeUntold(threadId: string, untold: Untold): void {
    if (!Object.keys(untold).length) {
      rmSync(untoldFile(threadId), { force: true });
      return;
    }
    mkdirSync(threadDir(threadId), { recursive: true, mode: 0o700 });
    writeFileAtomic(untoldFile(threadId), JSON.stringify(untold), { mode: 0o600 });
  }

  async function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = locks.get(key) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(work);
    const settled = run.catch(() => undefined);
    locks.set(key, settled);
    try {
      return await run;
    } finally {
      if (locks.get(key) === settled) locks.delete(key);
    }
  }

  const newestFirst = (log: VersionLog) => [...log.versions].reverse();

  return {
    async open(threadId, target, roots) {
      threadDir(threadId);
      const current = await readCurrent(target, roots);
      return { text: decodeText(current.bytes), sha: current.sha, versions: newestFirst(readLog(threadId, current.canonical)) };
    },

    async save({ threadId, target, roots, text, base, force }) {
      threadDir(threadId);
      const bytes = Buffer.from(text, "utf8");
      if (bytes.length > FILE_EDIT_LIMITS.bytes) throw editError(413, "file_too_large", "the edited file is too large to save here");
      const first = await readCurrent(target, roots);
      return serial(first.canonical, async () => {
        const current = await readCurrent(target, roots);
        if (current.canonical !== first.canonical) throw editError(409, "file_changed", "the file moved while it was being saved");
        if (!force && current.sha !== base) throw editError(409, "file_changed", "the file changed since you opened it");
        const log = readLog(threadId, current.canonical);
        if (current.sha === sha256(bytes)) return { sha: current.sha, versions: newestFirst(log) };
        if (log.versions.at(-1)?.sha !== current.sha) {
          keep(threadId, log, "before", current.bytes, current.sha);
          writeLog(threadId, log);
        }
        await replaceFile(current, bytes);
        const sha = sha256(bytes);
        keep(threadId, log, "you", bytes, sha);
        writeLog(threadId, log);
        writeUntold(threadId, { ...readUntold(threadId), [current.canonical]: { shown: target, at: now() } });
        return { sha, versions: newestFirst(log) };
      });
    },

    async version(threadId, target, roots, id) {
      threadDir(threadId);
      const current = await readCurrent(target, roots);
      const version = readLog(threadId, current.canonical).versions.find((each) => each.id === id);
      if (!version || !/^[\w-]+$/.test(id)) throw editError(404, "no_version", "that version is no longer kept");
      const file = join(folderOf(threadId, current.canonical), `${id}.bin`);
      if (!existsSync(file) || (await stat(file)).size > FILE_EDIT_LIMITS.bytes) throw editError(404, "no_version", "that version is no longer kept");
      return { text: decodeText(await readFile(file)), version };
    },

    untoldBlock(threadId) {
      if (!THREAD.test(threadId)) return null;
      const taken = Object.entries(readUntold(threadId));
      if (!taken.length) return null;
      const lines = taken.map(([, { shown }]) => clean(shown, FILE_EDIT_LIMITS.path));
      return {
        block: `${EDITED_NOTE}\n${recordsBlock("the files the person edited by hand", lines)}\n\n`,
        deliver() {
          const left = readUntold(threadId);
          // A save that landed after this block was made still needs telling.
          for (const [canonical, { at }] of taken) if (left[canonical]?.at === at) delete left[canonical];
          writeUntold(threadId, left);
        },
      };
    },
  };
}
