// The team's engine sign-ins in an audience's home; a personal plan's is each person's own instead (own-sign-ins.ts). Each
// audience keeps a copy where its engine looks; inside a bot box the team's file itself is bound over that copy, so a
// refreshed token lands in the team's file. Outside a box the engine writes its copy, and the next spawn in any audience
// takes the newest settled copy back into the team's file.
// An engine that renames each refresh into a folder of its own (EngineFolder.folders) gets no copies: the audience's
// folder is a link to the team's, which a box binds at its own path, so every audience reads and refreshes one sign-in.
import { chmodSync, closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { SharedFile } from "./layout.ts";

/** A copy written this recently may be half-written by its engine. */
export const SETTLED_MS = 2_000;

const stat = (path: string, follow: boolean): Stats | null => {
  try { return follow ? statSync(path) : lstatSync(path); } catch { return null; }
};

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

/** In place, so a box that has the team's file bound keeps seeing it. */
function writeInPlace(source: string, bytes: Buffer, from: Stats): void {
  const fd = openSync(source, "r+");
  try {
    if (!fstatSync(fd).isFile()) return;
    writeFileSync(fd, bytes);
    ftruncateSync(fd, bytes.length);
  } finally {
    closeSync(fd);
  }
  utimesSync(source, from.atime, from.mtime);
}

export type SignInSync = "copied" | "taken back" | "removed" | "same";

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
function newerCopy(path: string, team: Stats, now: number): { bytes: Buffer; stats: Stats } | null {
  const copy = stat(path, false);
  if (!copy?.isFile() || Math.floor(copy.mtimeMs) <= Math.floor(team.mtimeMs) || now - copy.mtimeMs < SETTLED_MS) return null;
  const bytes = readFileSync(path);
  return whole(path, bytes) && !refused(bytes) ? { bytes, stats: copy } : null;
}

/** `peers` are the same file in the other audiences' homes: the newest refresh any of them made becomes the team's. */
export function syncSignIn(file: SharedFile, peers: readonly string[] = [], now = Date.now()): SignInSync {
  let team = stat(file.source, true);
  let copy = stat(file.target, false);
  if (copy && !copy.isFile()) {
    rmSync(file.target, { recursive: true, force: true });
    copy = null;
  }
  if (!team?.isFile()) {
    if (!copy) return "same";
    rmSync(file.target, { force: true });
    return "removed";
  }
  let taken: SignInSync = "same";
  const newest = [file.target, ...peers].map((path) => newerCopy(path, team!, now)).filter((found) => found !== null)
    .sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)[0];
  if (newest) {
    writeInPlace(file.source, newest.bytes, newest.stats);
    team = stat(file.source, true)!;
    taken = "taken back";
  }
  const at = (stats: Stats) => Math.floor(stats.mtimeMs);
  if (copy && at(copy) > at(team) && now - copy.mtimeMs < SETTLED_MS) return taken;
  const bytes = readFileSync(file.source);
  if (copy && at(copy) === at(team) && copy.size === team.size && readFileSync(file.target).equals(bytes)) return taken;
  copyInto(file.target, bytes, team);
  return taken === "same" ? "copied" : taken;
}

export function syncSignIns(files: readonly SharedFile[], peers: (target: string) => readonly string[] = () => [], now = Date.now()): void {
  for (const file of files) {
    try { syncSignIn(file, peers(file.target), now); } catch {}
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
  mkdirSync(folder.source, { recursive: true, mode: 0o700 });
  if (folder.noSymlink) {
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
        );
      } catch {}
    }
    return existed ? "same" : "linked";
  }
  const team = real(folder.source);
  if (found?.isSymbolicLink() && team !== null && real(folder.target) === team) return "same";
  if (found?.isDirectory()) {
    for (const name of readdirSync(folder.target)) {
      const teamFile = stat(join(folder.source, name), true);
      if (!teamFile?.isFile()) continue;
      const newest = newerCopy(join(folder.target, name), teamFile, now);
      if (newest) writeInPlace(join(folder.source, name), newest.bytes, newest.stats);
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
