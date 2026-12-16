import { lstatSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, sep } from "node:path";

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

export async function oversizedFile(cwd: string, path: Buffer): Promise<boolean> {
  try {
    const stat = await lstat(Buffer.concat([Buffer.from(cwd + sep), path]));
    return stat.isFile() && stat.size > MAX_UNTRACKED_FILE_BYTES;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export function checkpointExcludes(cwd: string, tags: string, untracked: readonly Buffer[], known: readonly Buffer[] = []): Buffer[] {
  const paths = new Map<string, Buffer>(cacheDirsIn(cwd, tags).map((path) => [Buffer.from(path).toString("hex"), Buffer.from(path)]));
  for (const path of untracked) paths.set(path.toString("hex"), path);
  for (const path of known) {
    if (path[path.length - 1] === 47 && cacheTagged(cwd, path.toString("utf8"))) paths.set(path.toString("hex"), path);
  }
  return [...paths.values()].sort(Buffer.compare);
}

export function excludedFromMessage(message: string): Buffer[] {
  const encoded = /^Checkpoint-Excluded: ([A-Za-z0-9+/=]+)$/m.exec(message)?.[1];
  return encoded ? Buffer.from(encoded, "base64").toString("ascii").split("\n").filter(Boolean).map((path) => Buffer.from(path, "hex")) : [];
}

export function excludedMessage(paths: readonly Buffer[]): string {
  return paths.length ? `\n\nCheckpoint-Excluded: ${Buffer.from(paths.map((path) => path.toString("hex")).join("\n")).toString("base64")}` : "";
}
