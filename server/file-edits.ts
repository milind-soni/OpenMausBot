import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { open, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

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
  mode: number;
}

interface VersionLog {
  path: string;
  /** Oldest first. */
  versions: FileVersion[];
}

/** The files the person saved by hand in one conversation that its bot has not been told about yet, by canonical path. */
/** `save` names the save itself: two saves can share a millisecond. */
type Untold = Record<string, { shown: string; at: number; save?: string }>;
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
    return { canonical: file.path, bytes, sha: sha256(bytes), dev: opened.dev, ino: opened.ino, mode: opened.mode & 0o777 };
  } finally {
    await file.handle.close().catch(() => undefined);
  }
}

/** Writes the whole new text beside the file, then renames it over the file, so a reader sees the whole old or the whole
 * new file, never an empty or half written one. Only once the file is proven to be the same file, with the same text, in
 * the same folder, as was read: a path swapped meanwhile is never written, and the bot's write meanwhile is never lost. */
async function replaceFile(current: CurrentFile, bytes: Buffer): Promise<void> {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const folder = dirname(current.canonical);
  // A fixed short name: the file's own name may already be as long as the folder allows.
  const temp = join(folder, `.${randomUUID()}.tmp`);
  try {
    const staged = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, current.mode);
    try {
      await staged.writeFile(bytes);
      // The server's umask filtered the mode it was created with; the file keeps its own.
      await staged.chmod(current.mode);
      await staged.datasync();
    } finally {
      await staged.close();
    }
    // O_NONBLOCK: a FIFO swapped in meanwhile is refused below instead of hanging the save.
    const handle = await open(current.canonical, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== current.dev || opened.ino !== current.ino || (await realpath(folder)) !== folder) {
        throw editError(409, "file_changed", "the file was replaced while it was being saved");
      }
      if (sha256(await handle.readFile()) !== current.sha) throw editError(409, "file_changed", "the file changed while it was being saved");
    } finally {
      await handle.close();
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
export function createFileEdits({ dir, now = Date.now, alive = () => true }: {
  dir: string;
  now?: () => number;
  /** False once the conversation is deleted: a save still writing then keeps nothing its deletion would miss. */
  alive?: (threadId: string) => boolean;
}): FileEdits {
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
        if (!alive(threadId)) throw editError(404, "bad_thread", "no such conversation");
        const log = readLog(threadId, current.canonical);
        const sha = sha256(bytes);
        if (current.sha === sha) {
          // The file already holds this text. When a save wrote it but failed before keeping its version, finish that now;
          // otherwise there is nothing to keep.
          if (!log.versions.length || log.versions.at(-1)!.sha === sha) return { sha, versions: newestFirst(log) };
        } else {
          if (log.versions.at(-1)?.sha !== current.sha) {
            keep(threadId, log, "before", current.bytes, current.sha);
            writeLog(threadId, log);
          }
          await replaceFile(current, bytes);
          if (!alive(threadId)) return { sha, versions: [] };
        }
        // Telling the bot comes before keeping the version, so a save that fails between them is finished on its retry.
        writeUntold(threadId, { ...readUntold(threadId), [current.canonical]: { shown: target, at: now(), save: randomUUID() } });
        keep(threadId, log, "you", bytes, sha);
        writeLog(threadId, log);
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
          for (const [canonical, { at, save }] of taken) if (left[canonical]?.at === at && left[canonical].save === save) delete left[canonical];
          // The send is already accepted: a note that can't be marked told is told again next time, never a failed send.
          try {
            writeUntold(threadId, left);
          } catch (error) {
            console.warn("[file-edits] could not mark the hand-edit note as told:", error);
          }
        },
      };
    },
  };
}
