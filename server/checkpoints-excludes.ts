import { lstatSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, sep } from "node:path";
import { UntrackedScanError, runGitPaths } from "./checkpoints-paths.ts";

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

export type ExcludedFile = { path: Buffer; fingerprint?: string };

async function oversizedEntry(cwd: string, path: Buffer): Promise<ExcludedFile | undefined> {
  try {
    const prefix = Buffer.from(cwd + sep);
    for (let slash = path.indexOf(47); slash > 0; slash = path.indexOf(47, slash + 1)) {
      if (!(await lstat(Buffer.concat([prefix, path.subarray(0, slash)]))).isDirectory()) return undefined;
    }
    const stat = await lstat(Buffer.concat([prefix, path]), { bigint: true });
    return stat.isFile() && stat.size > MAX_UNTRACKED_FILE_BYTES
      ? { path: Buffer.from(path), fingerprint: [stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino].join(":") } : undefined;
  } catch {
    // A file whose size cannot be read is left to `git add --ignore-errors`: one unreadable path never costs the checkpoint.
    return undefined;
  }
}

export async function oversizedFile(cwd: string, path: Buffer): Promise<boolean> {
  return (await oversizedEntry(cwd, path)) !== undefined;
}

export async function untrackedExcludes(cwd: string, env: NodeJS.ProcessEnv, includeOversized: readonly string[], signal?: AbortSignal, known: readonly Buffer[] = []): Promise<ExcludedFile[]> {
  const paths = new Map<string, ExcludedFile>();
  const included = new Set(includeOversized.map((path) => Buffer.from(path).toString("hex")));
  try {
    await runGitPaths(["ls-files", "--others", "--exclude-standard", "-z"], cwd, env, async (path) => {
      if (path.includes(10) || path.includes(13) || included.has(path.toString("hex"))) return;
      const entry = await oversizedEntry(cwd, path);
      if (entry) paths.set(path.toString("hex"), entry);
    }, signal, known.filter((path) => path[path.length - 1] !== 47));
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UntrackedScanError(error instanceof Error ? error.message : String(error));
  }
  return [...paths.values()].sort((a, b) => Buffer.compare(a.path, b.path));
}

export function insideDirSet(dirs: readonly Buffer[]): (path: Buffer) => boolean {
  if (dirs.length === 0) return () => false;
  const set = new Set(dirs.map((dir) => dir.toString("hex")));
  return (path: Buffer) => {
    for (let slash = path.indexOf(47); slash !== -1 && slash + 1 < path.length; slash = path.indexOf(47, slash + 1)) {
      if (set.has(path.subarray(0, slash + 1).toString("hex"))) return true;
    }
    return false;
  };
}

export function checkpointExcludes(cwd: string, tags: string, untracked: readonly Buffer[], known: readonly Buffer[] = []): Buffer[] {
  const cacheDirs = new Map<string, Buffer>(cacheDirsIn(cwd, tags).map((path) => [Buffer.from(path).toString("hex"), Buffer.from(path)]));
  for (const path of known) {
    if (path[path.length - 1] === 47 && cacheTagged(cwd, path.toString("utf8"))) cacheDirs.set(path.toString("hex"), path);
  }
  const inCacheDir = insideDirSet([...cacheDirs.values()]);
  const paths = new Map<string, Buffer>(cacheDirs);
  for (const path of untracked) {
    if (!path.includes(10) && !path.includes(13) && !inCacheDir(path)) paths.set(path.toString("hex"), path);
  }
  return [...paths.values()].sort(Buffer.compare);
}

export function excludedFromMessage(message: string): ExcludedFile[] {
  const encoded = /^Checkpoint-Excluded: ([A-Za-z0-9+/=]+)$/m.exec(message)?.[1];
  if (!encoded) return [];
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  let records: unknown;
  try { records = decoded.startsWith("[") ? JSON.parse(decoded) : decoded.split("\n").filter(Boolean); } catch { return []; }
  if (!Array.isArray(records)) return [];
  return records.flatMap((record: unknown) => {
    const path = typeof record === "string" ? record : (record as { path?: unknown } | null)?.path;
    const fingerprint = typeof record === "object" && record !== null ? (record as { fingerprint?: unknown }).fingerprint : undefined;
    if (typeof path !== "string" || !/^(?:[0-9a-f]{2})+$/.test(path)) return [];
    const bytes = Buffer.from(path, "hex");
    if (bytes.includes(0) || bytes.includes(10) || bytes.includes(13)) return [];
    return [{ path: bytes, ...(typeof fingerprint === "string" && /^\d+:-?\d+:-?\d+:\d+$/.test(fingerprint) ? { fingerprint } : {}) }];
  });
}

export function excludedMessage(paths: readonly ExcludedFile[]): string {
  return paths.length ? `\n\nCheckpoint-Excluded: ${Buffer.from(JSON.stringify(paths.map(({ path, fingerprint }) => ({ path: path.toString("hex"), fingerprint })))).toString("base64")}` : "";
}

/** Paths omitted on one side only: an oversized file the turn made, or an omitted one it removed or shrank. A file omitted
 * on both sides is left out of the turn's list whatever its contents did, so a database or log that only grows beside the
 * turn never takes Put files back away. */
export function changedExclusions(before: readonly ExcludedFile[], after: readonly ExcludedFile[]): Set<string> {
  const previous = new Set(before.map(({ path }) => path.toString("hex")));
  const current = new Set(after.map(({ path }) => path.toString("hex")));
  return new Set([...previous, ...current].filter((path) => !previous.has(path) || !current.has(path)));
}

export async function removeStagedExclusions(cwd: string, env: NodeJS.ProcessEnv, excluded: ExcludedFile[], signal?: AbortSignal): Promise<ExcludedFile[]> {
  if (excluded.length === 0) return excluded;
  const omitted = new Map(excluded.map((entry) => [entry.path.toString("hex"), entry]));
  try {
    await runGitPaths(["ls-files", "--cached", "-z"], cwd, env, async (path) => { omitted.delete(path.toString("hex")); }, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UntrackedScanError(error instanceof Error ? error.message : String(error));
  }
  return [...omitted.values()];
}
