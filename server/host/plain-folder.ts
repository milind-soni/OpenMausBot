// Whether a folder that is no repository may be read into its checkpoint shadow before any message asks for it. A person may
// choose such a folder and never write there, so only an ordinary one qualifies: in the home folder, on its disk, small
// enough to be read in about a minute, and with every file really on this computer.
import { execFile } from "node:child_process";
import { lstat as systemLstat, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

import { MAX_UNTRACKED_FILE_BYTES } from "../checkpoints-excludes.ts";

export const PLAIN_FOLDER_MAX_BYTES = 2 * 1024 ** 3;
export const PLAIN_FOLDER_MAX_FILES = 50_000;
const FIND_TIMEOUT_MS = 30_000;
/** NTFS keeps a file smaller than its record (1 or 4 KB) inside the record, where Windows may count no space for it. */
const NTFS_RECORD_BYTES = 4096;

export interface PlainFolderHost {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  maxFiles?: number;
  /** Whether anything under the folder is a macOS cloud file that is not downloaded. */
  hasDataless?(folder: string, signal: AbortSignal): Promise<boolean>;
  lstat?(path: string): Promise<{ dev: number; size: number; blocks: number }>;
}

/** `find` opens no file, and reports a folder that is itself a placeholder before listing it, which would download its
 * names. macOS marks both with SF_DATALESS, which Node does not show. */
async function hasDataless(folder: string, signal: AbortSignal): Promise<boolean> {
  const { stdout } = await promisify(execFile)("/usr/bin/find", ["-x", folder, "-flags", "+dataless", "-print", "-quit"], { signal, timeout: FIND_TIMEOUT_MS, windowsHide: true });
  return stdout !== "";
}

/** Strictly inside. */
function under(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** The home folder's parts that sync apps and the system keep their files in. */
function offLimits(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "darwin") return [join(home, "Library")];
  if (platform !== "win32") return [];
  return [join(home, "AppData"), ...[env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].filter((path): path is string => Boolean(path))];
}

export async function mayReadPlainFolderAhead(folder: string, signal: AbortSignal, host: PlainFolderHost = {}): Promise<boolean> {
  const platform = host.platform ?? process.platform, lstat = host.lstat ?? systemLstat;
  try {
    const root = await realpath(folder), home = await realpath(host.home ?? homedir());
    if (!under(home, root)) return false;
    for (const path of offLimits(home, platform, host.env ?? process.env)) {
      const real = await realpath(path).catch(() => path);
      if (root === real || under(real, root)) return false;
    }
    const disk = (await lstat(home)).dev;
    if ((await lstat(root)).dev !== disk) return false;
    if (platform === "darwin" && await (host.hasDataless ?? hasDataless)(root, signal)) return false;
    let bytes = 0, files = 0;
    const waiting = [root];
    for (let directory = waiting.pop(); directory !== undefined; directory = waiting.pop()) {
      for await (const entry of await opendir(directory)) {
        if (signal.aborted) return false;
        files += 1;
        if (files > (host.maxFiles ?? PLAIN_FOLDER_MAX_FILES)) return false;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) waiting.push(path);
        else if (!entry.isFile()) continue;
        const { dev, size, blocks } = await lstat(path);
        // Another disk, or a network drive, mounted inside the folder.
        if (dev !== disk) return false;
        if (entry.isDirectory()) continue;
        // Windows keeps a cloud file that is not downloaded as an entry with a size and nothing on the disk. One no larger than
        // a file record looks the same as an ordinary file and is let through: reading it downloads those few bytes.
        if (platform === "win32" && size > NTFS_RECORD_BYTES && blocks === 0) return false;
        // A checkpoint leaves out a file above this size, so it costs nothing here.
        if (size <= MAX_UNTRACKED_FILE_BYTES) bytes += size;
        if (bytes > (host.maxBytes ?? PLAIN_FOLDER_MAX_BYTES)) return false;
      }
    }
    return !signal.aborted;
  } catch {
    return false;
  }
}
