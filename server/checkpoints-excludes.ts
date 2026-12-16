import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CACHE_TAG = "CACHEDIR.TAG";
export const MAX_UNTRACKED_FILE_BYTES = 100 * 1024 * 1024;

/** Cargo and other tools put caches outside target/ or build/; honour the standard CACHEDIR.TAG. */
function cacheTagged(cwd: string, directory: string): boolean {
  try {
    const path = join(cwd, directory, CACHE_TAG);
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= 4096 && readFileSync(path, "utf8").startsWith("Signature: 8a477f597d28d172789f06886806bc55");
  } catch {
    return false;
  }
}

function cacheDirsIn(cwd: string, listing: string): string[] {
  const dirs = new Set<string>();
  for (const tag of listing.split("\0")) {
    if (!tag.includes("/") || /[\r\n]/.test(tag)) continue;
    const directory = tag.slice(0, -CACHE_TAG.length);
    if (cacheTagged(cwd, directory)) dirs.add(directory);
  }
  return [...dirs].sort();
}

function oversizedFile(cwd: string, path: string): boolean {
  try {
    const stat = lstatSync(join(cwd, path));
    return stat.isFile() && stat.size > MAX_UNTRACKED_FILE_BYTES;
  } catch {
    return false;
  }
}

export function checkpointExcludes(cwd: string, tags: string, untracked: string, known: readonly string[] = []): string[] {
  const paths = new Set(cacheDirsIn(cwd, tags));
  for (const path of [...untracked.split("\0"), ...known]) {
    if (!path || /[\r\n]/.test(path)) continue;
    if (path.endsWith("/") ? cacheTagged(cwd, path) : oversizedFile(cwd, path)) paths.add(path);
  }
  return [...paths].sort();
}
