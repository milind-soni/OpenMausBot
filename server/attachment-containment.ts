import { createHash } from "node:crypto";
import {
  close as fsClose,
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  open as fsOpen,
  openSync,
  read as fsRead,
  readFileSync,
  realpathSync,
} from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ATTACHMENT_READ_FLAGS = constants.O_RDONLY
  | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0)
  | (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);

export interface ContainedAttachment {
  size: number;
  dev: number;
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
}

function sameFile(a: ContainedAttachment, b: ContainedAttachment): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

export function resolveContainedAttachmentSync(dir: string, path: string): ContainedAttachment | null {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) return null;
    const [realDir, realTarget] = [realpathSync(dir), realpathSync(path)];
    if (dirname(realTarget) !== realDir) return null;
    return { size: entry.size, dev: entry.dev, ino: entry.ino, ctimeMs: entry.ctimeMs, mtimeMs: entry.mtimeMs };
  } catch {
    return null;
  }
}

export async function resolveContainedAttachment(dir: string, path: string): Promise<ContainedAttachment | null> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) return null;
    const [realDir, realTarget] = await Promise.all([realpath(dir), realpath(path)]);
    if (dirname(realTarget) !== realDir) return null;
    return { size: entry.size, dev: entry.dev, ino: entry.ino, ctimeMs: entry.ctimeMs, mtimeMs: entry.mtimeMs };
  } catch {
    return null;
  }
}

export function readContainedBytesSync(dir: string, path: string): Buffer | null {
  const entry = resolveContainedAttachmentSync(dir, path);
  if (!entry) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, ATTACHMENT_READ_FLAGS);
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFile(opened, entry)) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export async function readContainedBytes(dir: string, path: string): Promise<Buffer | null> {
  const entry = await resolveContainedAttachment(dir, path);
  if (!entry) return null;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, ATTACHMENT_READ_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(opened, entry)) return null;
    return await handle.readFile();
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function digestContainedFile(
  dir: string,
  path: string,
  expectedBytes?: number,
): Promise<{ size: number; sha256: string | null } | null> {
  const entry = await resolveContainedAttachment(dir, path);
  if (!entry) return null;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, ATTACHMENT_READ_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(opened, entry)) return null;
    if (expectedBytes !== undefined && opened.size !== expectedBytes) {
      return { size: opened.size, sha256: null };
    }
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return { size: opened.size, sha256: hash.digest("hex") };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function isContainedRegularFile(dir: string, name: string): Promise<boolean> {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return false;
  const path = join(dir, name);
  const entry = await resolveContainedAttachment(dir, path);
  if (!entry) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, ATTACHMENT_READ_FLAGS);
    const opened = await handle.stat();
    return opened.isFile() && sameFile(opened, entry);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function attachmentStreamOptions(
  dir: string,
  expected: ContainedAttachment,
  start?: number,
  end?: number,
): Parameters<typeof createReadStream>[1] {
  return {
    ...(start !== undefined ? { start, end } : {}),
    fs: {
      open(target, _flags, mode, cb) {
        fsOpen(String(target), ATTACHMENT_READ_FLAGS, mode ?? 0o600, (openError, fd) => {
          if (openError) return cb(openError);
          try {
            const entry = lstatSync(String(target));
            const opened = fstatSync(fd);
            if (!entry.isFile() || !opened.isFile() || !sameFile(opened, expected) || !sameFile(entry, expected)) {
              try { closeSync(fd); } catch {}
              return cb(new Error("attachment changed or is not a regular file"));
            }
            if (dirname(realpathSync(String(target))) !== realpathSync(dir)) {
              try { closeSync(fd); } catch {}
              return cb(new Error("attachment resolved outside attachments directory"));
            }
          } catch (checkError) {
            try { closeSync(fd); } catch {}
            return cb(checkError as Error);
          }
          cb(null, fd);
        });
      },
      read: fsRead,
      close: fsClose,
    },
  };
}
