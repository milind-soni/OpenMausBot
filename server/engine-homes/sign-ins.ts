// The team's engine sign-ins in an audience's home; a personal plan's is each person's own instead (own-sign-ins.ts). Each
// audience keeps a copy where its engine looks; inside a bot box the team's file itself is bound over that copy, so a
// refreshed token lands in the team's file. Outside a box the engine writes its copy, and the next spawn in any audience
// takes the newest settled copy back into the team's file.
// An engine that renames each refresh into a folder of its own (EngineFolder.folders) gets no copies: the audience's
// folder is a link to the team's, which a box binds at its own path, so every audience reads and refreshes one sign-in.
import { chmodSync, closeSync, constants, fstatSync, ftruncateSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { SharedFile } from "./layout.ts";

/** A copy written this recently may be half-written by its engine. */
export const SETTLED_MS = 2_000;

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

const stat = (path: string, follow: boolean): Stats | null => {
  try { return follow ? statSync(path) : lstatSync(path); } catch { return null; }
};

type RegularFileRead =
  | { kind: "ok"; bytes: Buffer; stats: Stats }
  | { kind: "missing" }
  | { kind: "non-regular" };

/** Security: when `noFollow` is set, refuses symlinks and non-regular files on the opened descriptor so a path swapped
 * inside a writable bind mount can never redirect reads or writes onto an unrelated host file. */
function readRegularFile(path: string, noFollow: boolean): RegularFileRead {
  if (noFollow && O_NOFOLLOW === 0) {
    const info = stat(path, false);
    if (!info) return { kind: "missing" };
    if (!info.isFile()) return { kind: "non-regular" };
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (noFollow ? O_NOFOLLOW : 0) | O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "ELOOP" || code === "EISDIR" || code === "EMLINK" || code === "EFTYPE" || code === "ENXIO") return { kind: "non-regular" };
    if ((code === "EPERM" || code === "EACCES") && stat(path, !noFollow)?.isDirectory()) return { kind: "non-regular" };
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { kind: "non-regular" };
    return { kind: "ok", bytes: readFileSync(fd), stats };
  } finally {
    closeSync(fd);
  }
}

const whole = (path: string, bytes: Buffer): boolean => {
  if (!path.endsWith(".json")) return bytes.length > 0;
  try { JSON.parse(bytes.toString("utf8")); return true; } catch { return false; }
};

function copyInto(target: string, bytes: Buffer, from: Stats): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.omb`);
  writeFileSync(temporary, bytes, { mode: 0o600 });
  utimesSync(temporary, from.atime, from.mtime);
  renameSync(temporary, target);
}

/** In place, so a box that has the team's file bound keeps seeing it. Uses the open descriptor for truncate and timestamps. */
function writeInPlace(source: string, bytes: Buffer, from: Stats, noFollow: boolean): Stats | null {
  if (noFollow && O_NOFOLLOW === 0 && !stat(source, false)?.isFile()) return null;
  let fd: number;
  try {
    fd = openSync(source, constants.O_RDWR | (noFollow ? O_NOFOLLOW : 0) | O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (noFollow && (code === "ELOOP" || code === "EISDIR" || code === "ENOENT" || code === "EMLINK" || code === "EFTYPE" || code === "ENXIO")) return null;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    writeFileSync(fd, bytes);
    ftruncateSync(fd, bytes.length);
    futimesSync(fd, from.atime, from.mtime);
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type SignInSync = "copied" | "taken back" | "removed" | "same";

export interface SyncSignInOptions {
  /** Refuse symlinks and non-regular files at `file.source` (for directories bind-mounted read-write into a box). */
  noFollowSource?: boolean;
  /** Minimum age in ms before an audience copy is taken back; `0` after the writing process has already exited. */
  settledMs?: number;
}

/** kimi-code 2.5.2 (revokedTombstone) marks a sign-in its provider refused by emptying both tokens. One audience's copy
 * says only that its own refresh token was spent; the team's may be newer and good. */
function refused(bytes: Buffer): boolean {
  try {
    const token: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof token === "object" && token !== null && (token as Record<string, unknown>).access_token === "" && (token as Record<string, unknown>).refresh_token === "";
  } catch {
    return false;
  }
}

/** A copy an engine wrote outside a box after the team's file changed, once it has settled and reads whole. */
function newerCopy(path: string, team: Stats, now: number, settledMs: number): { bytes: Buffer; stats: Stats } | null {
  let read: RegularFileRead;
  try { read = readRegularFile(path, true); } catch { return null; }
  if (read.kind !== "ok") return null;
  if (Math.floor(read.stats.mtimeMs) <= Math.floor(team.mtimeMs) || now - read.stats.mtimeMs < settledMs) return null;
  return whole(path, read.bytes) && !refused(read.bytes) ? { bytes: read.bytes, stats: read.stats } : null;
}

/** `peers` are the same file in the other audiences' homes: the newest refresh any of them made becomes the team's. */
export function syncSignIn(
  file: SharedFile,
  peers: readonly string[] = [],
  now = Date.now(),
  options: SyncSignInOptions = {},
): SignInSync {
  const noFollowSource = options.noFollowSource === true;
  const settledMs = options.settledMs ?? SETTLED_MS;
  const sourceRead = readRegularFile(file.source, noFollowSource);
  if (sourceRead.kind === "non-regular" && noFollowSource) return "same";

  const targetRead = readRegularFile(file.target, true);
  let copy = targetRead.kind === "ok" ? targetRead : null;
  if (targetRead.kind === "non-regular") {
    rmSync(file.target, { recursive: true, force: true });
  }
  if (sourceRead.kind !== "ok") {
    if (!copy) return "same";
    rmSync(file.target, { force: true });
    return "removed";
  }

  let team = sourceRead.stats;
  let teamBytes = sourceRead.bytes;
  let taken: SignInSync = "same";
  const newest = [file.target, ...peers].map((path) => newerCopy(path, team, now, settledMs)).filter((found) => found !== null)
    .sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)[0];
  if (newest) {
    const written = writeInPlace(file.source, newest.bytes, newest.stats, noFollowSource);
    if (!written) return "same";
    team = written;
    teamBytes = newest.bytes;
    taken = "taken back";
  }
  const at = (stats: Stats) => Math.floor(stats.mtimeMs);
  if (copy && at(copy.stats) > at(team) && now - copy.stats.mtimeMs < settledMs) return taken;
  if (copy && at(copy.stats) === at(team) && copy.stats.size === team.size && copy.bytes.equals(teamBytes)) return taken;
  copyInto(file.target, teamBytes, team);
  return taken === "same" ? "copied" : taken;
}

export function syncSignIns(
  files: readonly SharedFile[],
  peers: (target: string) => readonly string[] = () => [],
  now = Date.now(),
  options?: SyncSignInOptions,
): void {
  for (const file of files) {
    try { syncSignIn(file, peers(file.target), now, options); } catch {}
  }
}

export type SignInFolderLink = "linked" | "same" | "absent" | "refused";

const real = (path: string): string | null => {
  try { return realpathSync(path); } catch { return null; }
};

/** The audience's sign-in folder as a link to the team's (a junction on Windows, which needs no Developer Mode). A folder
 * of copies from before has each sign-in an engine refreshed there outside a box taken back first, never a refused one.
 * "absent": the team has no folder of this engine, so nothing is linked; "refused": the system would not make the link,
 * and the caller keeps copies instead. */
export function linkSignInFolder(
  folder: SharedFile & { noSymlink?: boolean },
  now = Date.now(),
  peerFolders: readonly string[] = [],
): SignInFolderLink {
  const found = stat(folder.target, false);
  if (!stat(dirname(folder.source), true)?.isDirectory()) {
    if (found?.isSymbolicLink()) rmSync(folder.target, { force: true });
    else if (folder.noSymlink && found) rmSync(folder.target, { recursive: true, force: true });
    return "absent";
  }
  if (folder.noSymlink) {
    const sourceInfo = stat(folder.source, false);
    if (sourceInfo && !sourceInfo.isDirectory()) return "refused";
    mkdirSync(folder.source, { recursive: true, mode: 0o700 });
    const existed = found?.isDirectory() === true && !found.isSymbolicLink();
    if (found && !existed) rmSync(folder.target, { recursive: true, force: true });
    mkdirSync(dirname(folder.target), { recursive: true, mode: 0o700 });
    mkdirSync(folder.target, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try { chmodSync(folder.source, 0o700); } catch {}
      try { chmodSync(dirname(folder.target), 0o700); } catch {}
      try { chmodSync(folder.target, 0o700); } catch {}
    }
    const names = new Set<string>();
    try { for (const name of readdirSync(folder.source)) if (name.endsWith(".json")) names.add(name); } catch {}
    try { for (const name of readdirSync(folder.target)) if (name.endsWith(".json")) names.add(name); } catch {}
    for (const name of names) {
      try {
        syncSignIn(
          { source: join(folder.source, name), target: join(folder.target, name) },
          peerFolders.map((dir) => join(dir, name)),
          now,
          { noFollowSource: true },
        );
      } catch {}
    }
    return existed ? "same" : "linked";
  }
  mkdirSync(folder.source, { recursive: true, mode: 0o700 });
  const team = real(folder.source);
  if (found?.isSymbolicLink() && team !== null && real(folder.target) === team) return "same";
  if (found?.isDirectory()) {
    for (const name of readdirSync(folder.target)) {
      const teamFile = stat(join(folder.source, name), true);
      if (!teamFile?.isFile()) continue;
      const newest = newerCopy(join(folder.target, name), teamFile, now, SETTLED_MS);
      if (newest) writeInPlace(join(folder.source, name), newest.bytes, newest.stats, false);
    }
  }
  if (found) rmSync(folder.target, { recursive: true, force: true });
  mkdirSync(dirname(folder.target), { recursive: true, mode: 0o700 });
  try {
    symlinkSync(folder.source, folder.target, process.platform === "win32" ? "junction" : "dir");
    return "linked";
  } catch {
    return "refused";
  }
}
