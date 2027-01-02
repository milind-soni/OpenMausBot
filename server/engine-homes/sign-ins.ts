// The team's engine sign-ins in an audience's home; a personal plan's is each person's own instead (own-sign-ins.ts). Each
// audience keeps a copy where its engine looks; inside a bot box the team's file itself is bound over that copy, so a
// refreshed token lands in the team's file. Outside a box the engine writes its copy, and the next spawn in any audience
// takes the newest settled copy back into the team's file.
// An engine that renames each refresh into a folder of its own (EngineFolder.folders) gets no copies: the audience's
// folder is a link to the team's, which a box binds at its own path, so every audience reads and refreshes one sign-in.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, ftruncateSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { under } from "../bot-box/plan.ts";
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

function copyInto(target: string, bytes: Buffer, from: Stats, targetRoot?: string): boolean {
  if (!safeTargetParent(target, targetRoot)) return false;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (!safeTargetParent(target, targetRoot)) return false;
  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(8).toString("hex")}.omb`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
  let closed = false;
  try {
    writeFileSync(fd, bytes);
    futimesSync(fd, from.atime, from.mtime);
    closeSync(fd);
    closed = true;
    if (!safeTargetParent(target, targetRoot)) {
      try { rmSync(temporary, { force: true }); } catch {}
      return false;
    }
    renameSync(temporary, target);
    return true;
  } catch (error) {
    if (!closed) try { closeSync(fd); } catch {}
    try { rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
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

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export interface SyncSignInOptions {
  /** Refuse symlinks and non-regular files at `file.source` (for directories bind-mounted read-write into a box). */
  noFollowSource?: boolean;
  /** Minimum age in ms before an audience copy is taken back; `0` after the writing process has already exited. */
  settledMs?: number;
  /** Fixed audience home root: refuse any operation when an existing path component below it is not a real directory. */
  targetRoot?: string;
  /** SHA-256 hex digest of the target at spawn time; allows taking back a changed target on a same-millisecond mtime
   * tie only when the team file still matches that baseline. */
  baselineSha256?: string;
  /** Existing peer audience copies to update atomically after taking back a refreshed copy. */
  fanOut?: readonly string[];
}

export interface SyncSignInsOptions extends Omit<SyncSignInOptions, "baselineSha256" | "fanOut"> {
  /** Per-target SHA-256 baselines keyed by resolved target path (from `snapshotSignInHashes`). */
  baselines?: ReadonlyMap<string, string>;
  /** Peer audience copies for each target to update atomically after a take-back. */
  fanOut?: (target: string) => readonly string[];
}

/** Snapshots SHA-256 digests of existing regular sign-in targets under `targetRoot` for same-millisecond take-back. */
export function snapshotSignInHashes(files: readonly SharedFile[], targetRoot?: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const file of files) {
    const target = resolve(file.target);
    if (!safeTargetParent(target, targetRoot)) continue;
    let read: RegularFileRead;
    try { read = readRegularFile(target, true); } catch { continue; }
    if (read.kind === "ok") hashes.set(target, sha256(read.bytes));
  }
  return hashes;
}

export type LinkSignInFolderOptions = Pick<SyncSignInOptions, "targetRoot">;

/** Security: verifies every existing component below `root` down to `dir` is a real directory (never a symlink) and
 * that `dir`'s real path matches its lexical position under `root`. When `root` is omitted, checks `dir` itself. */
function safeDirChain(dir: string, root?: string): boolean {
  const resolvedDir = resolve(dir);
  if (root === undefined) {
    try {
      return lstatSync(resolvedDir).isDirectory();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  const resolvedRoot = resolve(root);
  if (!under(resolvedDir, resolvedRoot)) return false;
  let rootExists = true;
  try {
    if (!lstatSync(resolvedRoot).isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") rootExists = false;
    else return false;
  }
  if (!rootExists) return true;
  const relDir = relative(resolvedRoot, resolvedDir);
  let cursor = resolvedRoot;
  let dirExists = true;
  for (const segment of relDir ? relDir.split(sep) : []) {
    cursor = join(cursor, segment);
    let info: Stats;
    try {
      info = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        dirExists = false;
        break;
      }
      return false;
    }
    if (!info.isDirectory()) return false;
  }
  if (!dirExists) return true;
  const realRoot = real(resolvedRoot);
  const realDir = real(resolvedDir);
  return realRoot !== null && realDir !== null && realDir === (relDir ? join(realRoot, relDir) : realRoot);
}

function safeTargetParent(target: string, root?: string): boolean {
  const resolvedTarget = resolve(target);
  if (root !== undefined) {
    const resolvedRoot = resolve(root);
    if (!under(resolvedTarget, resolvedRoot) || resolvedTarget === resolvedRoot) return false;
  }
  return safeDirChain(dirname(resolvedTarget), root);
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
function newerCopy(
  path: string,
  team: Stats,
  now: number,
  settledMs: number,
  allowSameMtimeWithBytes?: Buffer,
): { bytes: Buffer; stats: Stats } | null {
  let read: RegularFileRead;
  try { read = readRegularFile(path, true); } catch { return null; }
  if (read.kind !== "ok") return null;
  if (settledMs > 0 && now - read.stats.mtimeMs < settledMs) return null;
  const copyAt = Math.floor(read.stats.mtimeMs);
  const teamAt = Math.floor(team.mtimeMs);
  if (copyAt < teamAt) return null;
  if (copyAt === teamAt) {
    if (allowSameMtimeWithBytes === undefined || read.bytes.equals(allowSameMtimeWithBytes)) return null;
  }
  return whole(path, read.bytes) && !refused(read.bytes) ? { bytes: read.bytes, stats: read.stats } : null;
}

function peerRootOf(resolvedPeer: string, target: string, targetRoot?: string): string | undefined {
  if (targetRoot === undefined) return undefined;
  const rel = relative(resolve(targetRoot), target);
  const suffix = `${sep}${rel}`;
  if (!resolvedPeer.endsWith(suffix)) return undefined;
  const peerRoot = resolvedPeer.slice(0, resolvedPeer.length - suffix.length);
  return peerRoot || undefined;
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
  const target = resolve(file.target);
  const { targetRoot } = options;
  if (!safeTargetParent(target, targetRoot)) return "same";
  const sourceRead = readRegularFile(file.source, noFollowSource);
  if (sourceRead.kind === "non-regular" && noFollowSource) return "same";

  const targetRead = readRegularFile(target, true);
  const copy = targetRead.kind === "ok" ? targetRead : null;
  if (targetRead.kind === "non-regular") {
    if (!safeTargetParent(target, targetRoot)) return "same";
    rmSync(target, { recursive: true, force: true });
  }
  if (sourceRead.kind !== "ok") {
    if (!copy) return "same";
    if (!safeTargetParent(target, targetRoot)) return "same";
    rmSync(target, { force: true });
    return "removed";
  }

  let team = sourceRead.stats;
  let teamBytes = sourceRead.bytes;
  let taken: SignInSync = "same";
  const sameMtimeTeamBytes = options.baselineSha256 !== undefined && sha256(teamBytes) === options.baselineSha256
    ? teamBytes
    : undefined;
  const peerSafe = (path: string): boolean => {
    const resolvedPeer = resolve(path);
    return safeTargetParent(resolvedPeer, peerRootOf(resolvedPeer, target, targetRoot));
  };
  const newest = [
    ...(peerSafe(target) ? [newerCopy(target, team, now, settledMs, sameMtimeTeamBytes)] : []),
    ...peers.filter(peerSafe).map((path) => newerCopy(path, team, now, settledMs)),
  ].filter((found) => found !== null)
    .sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)[0];
  if (newest) {
    const written = writeInPlace(file.source, newest.bytes, newest.stats, noFollowSource);
    if (!written) return "same";
    team = written;
    teamBytes = newest.bytes;
    taken = "taken back";
  }
  const at = (stats: Stats) => Math.floor(stats.mtimeMs);
  if (taken === "taken back" && options.fanOut?.length) {
    for (const peer of options.fanOut) {
      const resolvedPeer = resolve(peer);
      if (resolvedPeer === target) continue;
      const peerRoot = peerRootOf(resolvedPeer, target, targetRoot);
      if (!safeTargetParent(resolvedPeer, peerRoot)) continue;
      let peerRead: RegularFileRead;
      try { peerRead = readRegularFile(resolvedPeer, true); } catch { continue; }
      if (peerRead.kind !== "ok") continue;
      if (at(peerRead.stats) > at(team)) continue;
      if (at(peerRead.stats) === at(team) && peerRead.stats.size === team.size && peerRead.bytes.equals(teamBytes)) continue;
      try { copyInto(resolvedPeer, teamBytes, team, peerRoot); } catch {}
    }
  }
  if (copy && at(copy.stats) > at(team) && settledMs > 0 && now - copy.stats.mtimeMs < settledMs) return taken;
  if (copy && at(copy.stats) === at(team) && copy.stats.size === team.size && copy.bytes.equals(teamBytes)) return taken;
  if (!copyInto(target, teamBytes, team, targetRoot)) return "same";
  return taken === "same" ? "copied" : taken;
}

export function syncSignIns(
  files: readonly SharedFile[],
  peers: (target: string) => readonly string[] = () => [],
  now = Date.now(),
  options?: SyncSignInsOptions,
): void {
  const { baselines, fanOut, ...perFile } = options ?? {};
  for (const file of files) {
    const baselineSha256 = baselines?.get(resolve(file.target));
    const peerCopies = fanOut?.(file.target);
    try {
      syncSignIn(file, peers(file.target), now, {
        ...perFile,
        ...(baselineSha256 === undefined ? {} : { baselineSha256 }),
        ...(peerCopies === undefined ? {} : { fanOut: peerCopies }),
      });
    } catch {}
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
  options: LinkSignInFolderOptions = {},
): SignInFolderLink {
  const target = resolve(folder.target);
  const { targetRoot } = options;
  if (!safeTargetParent(target, targetRoot)) return "refused";
  const found = stat(target, false);
  if (!stat(dirname(folder.source), true)?.isDirectory()) {
    if (found?.isSymbolicLink()) rmSync(target, { force: true });
    else if (folder.noSymlink && found) rmSync(target, { recursive: true, force: true });
    return "absent";
  }
  if (folder.noSymlink) {
    const sourceInfo = stat(folder.source, false);
    if (sourceInfo && !sourceInfo.isDirectory()) return "refused";
    mkdirSync(folder.source, { recursive: true, mode: 0o700 });
    const existed = found?.isDirectory() === true && !found.isSymbolicLink();
    if (found && !existed) {
      if (!safeTargetParent(target, targetRoot)) return "refused";
      rmSync(target, found.isSymbolicLink() ? { force: true } : { recursive: true, force: true });
    }
    if (!safeTargetParent(target, targetRoot)) return "refused";
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (!safeTargetParent(target, targetRoot)) return "refused";
    mkdirSync(target, { recursive: true, mode: 0o700 });
    if (!safeTargetParent(target, targetRoot) || !safeDirChain(target, targetRoot)) return "refused";
    if (process.platform !== "win32") {
      try { chmodSync(folder.source, 0o700); } catch {}
      try { chmodSync(dirname(target), 0o700); } catch {}
      try { chmodSync(target, 0o700); } catch {}
    }
    const names = new Set<string>();
    try { for (const name of readdirSync(folder.source)) if (name.endsWith(".json")) names.add(name); } catch {}
    try { for (const name of readdirSync(target)) if (name.endsWith(".json")) names.add(name); } catch {}
    for (const name of names) {
      try {
        syncSignIn(
          { source: join(folder.source, name), target: join(target, name) },
          peerFolders.map((dir) => join(dir, name)),
          now,
          { noFollowSource: true, targetRoot: targetRoot ?? target },
        );
      } catch {}
    }
    return existed ? "same" : "linked";
  }
  mkdirSync(folder.source, { recursive: true, mode: 0o700 });
  const team = real(folder.source);
  if (found?.isSymbolicLink() && team !== null && real(target) === team) return "same";
  if (found?.isDirectory()) {
    for (const name of readdirSync(target)) {
      const teamFile = stat(join(folder.source, name), true);
      if (!teamFile?.isFile()) continue;
      const newest = newerCopy(join(target, name), teamFile, now, SETTLED_MS);
      if (newest) writeInPlace(join(folder.source, name), newest.bytes, newest.stats, false);
    }
  }
  if (found) {
    if (!safeTargetParent(target, targetRoot)) return "refused";
    rmSync(target, found.isSymbolicLink() ? { force: true } : { recursive: true, force: true });
  }
  if (!safeTargetParent(target, targetRoot)) return "refused";
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (!safeTargetParent(target, targetRoot)) return "refused";
  try {
    symlinkSync(folder.source, target, process.platform === "win32" ? "junction" : "dir");
    return "linked";
  } catch {
    return "refused";
  }
}
