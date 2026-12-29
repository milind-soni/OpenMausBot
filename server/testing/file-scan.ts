// A running server or engine removes files while a scan walks its folder (a finished run's record, a SQLite journal, a
// temporary file renamed into place). A look that meets one is made again, so a renamed file is never skipped unread;
// only the last look skips what vanishes. Any error other than ENOENT throws.
import { lstatSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { join, relative } from "node:path";

export interface FileScanOptions {
  /** Follow symbolic links (stat) instead of skipping them (lstat). Default false. */
  followLinks?: boolean;
  /** Files larger than this are not read. Default 20 MB. */
  maxBytes?: number;
  /** Folders with this name are not entered (e.g. "node_modules"). */
  skipDirs?: readonly string[];
  /** Only files for which this returns true are read. */
  include?: (path: string) => boolean;
  /** Looks made before the last one, which skips what vanishes. Default 20. */
  tries?: number;
}

const gone = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

class Vanished extends Error {}

function look<T>(root: string, pick: (path: string, bytes: Buffer) => T | undefined, options: FileScanOptions, tolerate: boolean): T[] {
  const out: T[] = [];
  const maxBytes = options.maxBytes ?? 20_000_000;
  const vanished = (error: unknown) => {
    if (!gone(error)) throw error;
    if (!tolerate) throw new Vanished();
  };
  const walk = (folder: string) => {
    let names: string[];
    try { names = readdirSync(folder); } catch (error) { vanished(error); return; }
    for (const name of names) {
      const path = join(folder, name);
      let info: Stats;
      try { info = options.followLinks ? statSync(path) : lstatSync(path); } catch (error) { vanished(error); continue; }
      if (info.isDirectory()) {
        if (!options.skipDirs?.includes(name)) walk(path);
        continue;
      }
      if (!info.isFile() || info.size > maxBytes || (options.include && !options.include(path))) continue;
      let bytes: Buffer;
      try { bytes = readFileSync(path); } catch (error) { vanished(error); continue; }
      const picked = pick(path, bytes);
      if (picked !== undefined) out.push(picked);
    }
  };
  try { statSync(root); } catch (error) { if (gone(error)) return out; throw error; }
  walk(root);
  return out;
}

/** What `pick` returns for every regular file under `root` (undefined leaves a file out). A missing root is empty. */
export function scanFiles<T>(root: string, pick: (path: string, bytes: Buffer) => T | undefined, options: FileScanOptions = {}): T[] {
  const tries = options.tries ?? 20;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      return look(root, pick, options, false);
    } catch (error) {
      if (!(error instanceof Vanished)) throw error;
    }
  }
  return look(root, pick, options, true);
}

/** Every regular file under `root` that holds `needle`, as a path from `root`, sorted. */
export function filesHolding(root: string, needle: string | Buffer, options: FileScanOptions = {}): string[] {
  return scanFiles(root, (path, bytes) => bytes.includes(needle) ? relative(root, path) : undefined, options).sort();
}

/** Every regular file under `root`, with its bytes as latin1 text (byte for byte, so any token's ASCII is found). */
export function filesText(root: string, options: FileScanOptions = {}): Array<{ path: string; text: string }> {
  return scanFiles(root, (path, bytes) => ({ path, text: bytes.toString("latin1") }), options);
}
