// What a flipped folder sets aside (docs/design/threads-in-sqlite.md, section 4 (c2)). Nothing here removes a file:
// a file a recovery choice replaces is renamed inside the data folder, and a file the server will not use is copied.
// - `<name>.aside-<time>`: what a recovery choice replaced. registry.db moves with its log and shared memory, under
//   names SQLite opens together (`registry.db.aside-<time>`, `…-wal`, `…-shm`), so the set is still one database.
// - `bots.json.unaccepted-<time>` / `groups.json.unaccepted-<time>`: a copy of a registry file whose content this
//   server never wrote, kept before the server writes over it. One copy per distinct content.
// A workspace backup carries none of them (workspace-backup-policy.ts).
import { chmodSync, constants, copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { renameWithRetry } from "./atomic.ts";
import { registryDbPath } from "./registry-db.ts";

export const ASIDE_TAG = "aside";
const DB_SIDECARS = ["-wal", "-shm", "-journal"] as const;

export const asidePath = (file: string, stamp: number): string => `${file}.${ASIDE_TAG}-${Math.floor(stamp)}`;

/** Test seam: runs after each rename of a database set (a crash test ends the process between two of them). */
export const asideFaults = { afterRename: null as null | ((from: string) => void) };

function renameAside(from: string, to: string): string | null {
  // `to` is named by the moment of one choice: when it is there, that choice already moved the file, and what is at
  // `from` now is what the choice put in its place. Never moved twice, never renamed over.
  if (existsSync(to)) return to;
  if (!existsSync(from)) return null;
  renameWithRetry(from, to);
  asideFaults.afterRename?.(from);
  return to;
}

/** Moves `file` aside. Returns where it is now, or null when there was nothing to move. Safe to run again. */
export const moveFileAside = (file: string, stamp: number): string | null => renameAside(file, asidePath(file, stamp));

/**
 * Moves registry.db aside together with its log and shared memory. The database goes first: a process that dies
 * between the renames leaves a folder with no registry.db, which stops the next start (and this runs again), never a
 * database opened without its log. Returns the paths now aside.
 */
export function moveDatabaseAside(dataDir: string, stamp: number): string[] {
  const db = registryDbPath(dataDir), aside = asidePath(db, stamp);
  const moved: string[] = [];
  const main = renameAside(db, aside);
  if (main) moved.push(main);
  for (const suffix of DB_SIDECARS) {
    const one = renameAside(`${db}${suffix}`, `${main ?? aside}${suffix}`);
    if (one) moved.push(one);
  }
  return moved;
}

/** The log, shared memory or journal still beside registry.db's name. A database must never be put at that name while
 * one is there: SQLite would replay another database's log into it. */
export const databaseSidecars = (dataDir: string): string[] =>
  DB_SIDECARS.map((suffix) => `${registryDbPath(dataDir)}${suffix}`).filter((path) => existsSync(path));

/** Copies `file` (whose text is `text`) beside itself as `<file>.unaccepted-<time>`, unless a copy with the same
 * content is already there. Returns the copy's path, or null when the copy could not be made. */
export function keepUnacceptedCopy(file: string, text: string, now: () => number = Date.now): string | null {
  const dir = dirname(file), prefix = `${basename(file)}.unaccepted-`;
  try {
    const size = Buffer.byteLength(text, "utf8");
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const path = join(dir, name);
      try { if (statSync(path).size === size && readFileSync(path, "utf8") === text) return path; } catch {}
    }
    const stamp = Math.floor(now());
    let dest = join(dir, `${prefix}${stamp}`);
    for (let i = 1; existsSync(dest); i++) dest = join(dir, `${prefix}${stamp}-${i}`);
    copyFileSync(file, dest, constants.COPYFILE_EXCL);
    try { chmodSync(dest, 0o600); } catch {}
    return dest;
  } catch {
    return null;
  }
}

/** How many set-aside files the folder holds, and their size: for the doctor and the health report. */
export function asideFiles(dataDir: string): { count: number; bytes: number } {
  let count = 0, bytes = 0;
  try {
    for (const name of readdirSync(dataDir)) {
      if (!/^(?:bots\.json|groups\.json|registry\.db|registry\.generation)\.(?:aside|unaccepted|damaged)-/.test(name)) continue;
      try { bytes += statSync(join(dataDir, name)).size; count++; } catch {}
    }
  } catch {}
  return { count, bytes };
}
