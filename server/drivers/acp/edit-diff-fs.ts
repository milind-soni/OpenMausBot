import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const PRE_EDIT_FILE_LIMIT = 1024 * 1024;

const BINARY_PROBE_BYTES = 8 * 1024;
// Node 24 omits Darwin's O_NOFOLLOW_ANY (rejects symlinks in every component; incompatible with O_NOFOLLOW).
const O_NOFOLLOW_ANY = 0x20000000;

export type DiskReadResult =
  | { kind: "file"; text: string; displayPath: string }
  | { kind: "missing"; displayPath: string }
  | { kind: "outside" | "binary" | "unreadable" };

export function sanitizeSingleLinePath(path: string): string {
  return path.replace(/[\r\n]+/gu, " ");
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosixRelative(realCwd: string, target: string): string {
  const rel = relative(realCwd, target);
  const display = rel ? rel.split(sep).join("/") : basename(target);
  return sanitizeSingleLinePath(display);
}

/** Canonicalizes the deepest existing ancestor so a symlinked directory above missing segments cannot escape `realCwd`. */
function canonicalizeWithMissingTail(candidate: string): { real: string; missing: boolean } | null {
  let current = candidate;
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(current);
      return { real: tail.length > 0 ? join(real, ...tail) : real, missing: tail.length > 0 };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return null;
      // Refuse dangling symlinks instead of walking past them.
      try {
        lstatSync(current);
        return null;
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException | null)?.code !== "ENOENT") return null;
      }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function verifyOpenedFdConfinement(
  fd: number,
  stat: BigIntStats,
  realCandidate: string,
  realCwd: string,
): boolean {
  if (process.platform === "linux") {
    const actual = readlinkSync(`/proc/self/fd/${fd}`);
    if (actual !== realCandidate || !isInsideRoot(realCwd, actual)) return false;
  } else if (process.platform !== "darwin") {
    const postReal = realpathSync.native(realCandidate);
    if (postReal !== realCandidate || !isInsideRoot(realCwd, postReal)) return false;
  }
  const postStat = lstatSync(realCandidate, { bigint: true });
  return postStat.isFile() && postStat.dev === stat.dev && postStat.ino === stat.ino;
}

/** Reads a pre-edit workspace file synchronously with symlink/root containment, fd-verified open, size cap, and binary guard. */
export function readPreEditWorkspaceFile(rawPath: string, cwd: string): DiskReadResult {
  if (!rawPath || rawPath.includes("\0") || !cwd || cwd.includes("\0")) return { kind: "outside" };
  let realCwd: string;
  try {
    realCwd = realpathSync.native(cwd);
  } catch {
    return { kind: "outside" };
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realCwd, rawPath);
  if (!isAbsolute(rawPath) && !isInsideRoot(realCwd, candidate)) return { kind: "outside" };

  let lstat: ReturnType<typeof lstatSync> | undefined;
  try {
    lstat = lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      const resolved = canonicalizeWithMissingTail(candidate);
      if (!resolved || !isInsideRoot(realCwd, resolved.real)) return { kind: "outside" };
      return { kind: "missing", displayPath: toPosixRelative(realCwd, resolved.real) };
    }
    return { kind: "unreadable" };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) return { kind: "outside" };

  let realCandidate: string;
  try {
    realCandidate = realpathSync.native(candidate);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isInsideRoot(realCwd, realCandidate)) return { kind: "outside" };

  const openFlags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (process.platform === "darwin" ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0));
  let fd: number;
  try {
    fd = openSync(realCandidate, openFlags);
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ELOOP"
      ? { kind: "outside" }
      : { kind: "unreadable" };
  }

  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(PRE_EDIT_FILE_LIMIT)) return { kind: "unreadable" };
    if (!verifyOpenedFdConfinement(fd, stat, realCandidate, realCwd)) return { kind: "outside" };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(Number(stat.size), 4096), 64 * 1024);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > PRE_EDIT_FILE_LIMIT) return { kind: "unreadable" };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES));
    if (probe.includes(0)) return { kind: "binary" };
    return { kind: "file", text: buf.toString("utf8"), displayPath: toPosixRelative(realCwd, realCandidate) };
  } catch {
    return { kind: "unreadable" };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

export function normalizeDisplayPath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  const fallback = sanitizeSingleLinePath(trimmed.replaceAll("\\", "/"));
  if (!cwd || !trimmed || trimmed.includes("\0")) return fallback;
  try {
    const realCwd = realpathSync.native(cwd);
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realCwd, trimmed);
    if (!isAbsolute(trimmed) && !isInsideRoot(realCwd, candidate)) return fallback;
    const canonical = canonicalizeWithMissingTail(candidate);
    if (canonical && isInsideRoot(realCwd, canonical.real)) {
      return toPosixRelative(realCwd, canonical.real);
    }
  } catch {}
  return fallback;
}
