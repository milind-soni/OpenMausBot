import {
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
import { redactSecretsInText } from "../../redact.ts";
import { redactSingleLinePath } from "./edit-diff-redact.ts";

export const PRE_EDIT_FILE_LIMIT = 1024 * 1024;

const BINARY_PROBE_BYTES = 8 * 1024;
// Node 24 omits Darwin's O_NOFOLLOW_ANY (rejects symlinks in every component; incompatible with O_NOFOLLOW).
const O_NOFOLLOW_ANY = 0x20000000;

export type DiskReadResult =
  | { kind: "file"; text: string; displayPath: string }
  | { kind: "missing"; displayPath: string }
  | { kind: "outside" | "binary" | "unreadable" };

export interface PreEditFileStats {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface PreEditFs {
  readonly platform: NodeJS.Platform;
  realpathNative(path: string): string;
  lstatBigInt(path: string): PreEditFileStats;
  openSync(path: string, flags: number): number;
  fstatBigInt(fd: number): Pick<PreEditFileStats, "dev" | "ino" | "size" | "isFile">;
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
  readlinkSync(path: string): string;
  closeSync(fd: number): void;
}

const DEFAULT_FS: PreEditFs = {
  get platform() {
    return process.platform;
  },
  realpathNative: (path) => realpathSync.native(path),
  lstatBigInt: (path) => lstatSync(path, { bigint: true }),
  openSync,
  fstatBigInt: (fd) => fstatSync(fd, { bigint: true }),
  readSync,
  readlinkSync: (path) => readlinkSync(path),
  closeSync,
};

function isSameFileIdentity(
  left: Pick<PreEditFileStats, "dev" | "ino">,
  right: Pick<PreEditFileStats, "dev" | "ino">,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosixRelative(realCwd: string, target: string): string {
  const rel = relative(realCwd, target);
  const display = rel ? rel.split(sep).join("/") : basename(target);
  return redactSingleLinePath(display, redactSecretsInText);
}

function redactFallbackPath(trimmed: string): string {
  const scrubbed = redactSecretsInText(trimmed).replaceAll("\\", "/");
  return redactSingleLinePath(scrubbed, redactSecretsInText);
}

/** Canonicalizes the deepest existing ancestor so a symlinked directory above missing segments cannot escape `realCwd`. */
function canonicalizeWithMissingTail(
  candidate: string,
  fs: Pick<PreEditFs, "realpathNative" | "lstatBigInt"> = DEFAULT_FS,
): { real: string; missing: boolean } | null {
  let current = candidate;
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathNative(current);
      return { real: tail.length > 0 ? join(real, ...tail) : real, missing: tail.length > 0 };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return null;
      // Refuse dangling symlinks instead of walking past them.
      try {
        fs.lstatBigInt(current);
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
  preStat: Pick<PreEditFileStats, "dev" | "ino">,
  stat: Pick<PreEditFileStats, "dev" | "ino">,
  realCandidate: string,
  realCwd: string,
  fs: PreEditFs,
): boolean {
  if (!isSameFileIdentity(preStat, stat)) return false;
  if (fs.platform === "linux") {
    const actual = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (actual !== realCandidate || !isInsideRoot(realCwd, actual)) return false;
  } else if (fs.platform !== "darwin") {
    const postReal = fs.realpathNative(realCandidate);
    if (postReal !== realCandidate || !isInsideRoot(realCwd, postReal)) return false;
  }
  const postStat = fs.lstatBigInt(realCandidate);
  return !postStat.isSymbolicLink() && postStat.isFile() && isSameFileIdentity(postStat, stat);
}

/** Reads a pre-edit workspace file synchronously with symlink/root containment, fd-verified open, size cap, and binary guard. */
export function readPreEditWorkspaceFile(
  rawPath: string,
  cwd: string,
  overrides?: Partial<PreEditFs>,
): DiskReadResult {
  if (!rawPath || rawPath.includes("\0") || !cwd || cwd.includes("\0")) return { kind: "outside" };
  const fs: PreEditFs = overrides ? { ...DEFAULT_FS, ...overrides } : DEFAULT_FS;
  let realCwd: string;
  try {
    realCwd = fs.realpathNative(cwd);
  } catch {
    return { kind: "outside" };
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realCwd, rawPath);
  if (!isAbsolute(rawPath) && !isInsideRoot(realCwd, candidate)) return { kind: "outside" };

  let initialStat: PreEditFileStats;
  try {
    initialStat = fs.lstatBigInt(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      const resolved = canonicalizeWithMissingTail(candidate, fs);
      if (!resolved || !isInsideRoot(realCwd, resolved.real)) return { kind: "outside" };
      return { kind: "missing", displayPath: toPosixRelative(realCwd, resolved.real) };
    }
    return { kind: "unreadable" };
  }

  if (initialStat.isSymbolicLink() || !initialStat.isFile()) return { kind: "outside" };

  let realCandidate: string;
  try {
    realCandidate = fs.realpathNative(candidate);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isInsideRoot(realCwd, realCandidate)) return { kind: "outside" };

  let preStat: PreEditFileStats;
  try {
    preStat = fs.lstatBigInt(realCandidate);
  } catch {
    return { kind: "unreadable" };
  }
  if (preStat.isSymbolicLink() || !preStat.isFile() || !isSameFileIdentity(initialStat, preStat)) {
    return { kind: "outside" };
  }
  // Platforms without O_NOFOLLOW_ANY or /proc/self/fd re-check the canonical path after lstat before opening.
  if (fs.platform !== "darwin" && fs.platform !== "linux") {
    let preReal: string;
    try {
      preReal = fs.realpathNative(realCandidate);
    } catch {
      return { kind: "unreadable" };
    }
    if (preReal !== realCandidate || !isInsideRoot(realCwd, preReal)) return { kind: "outside" };
  }

  const openFlags =
    fs.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (fs.platform === "darwin" ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0));
  let fd: number;
  try {
    fd = fs.openSync(realCandidate, openFlags);
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ELOOP"
      ? { kind: "outside" }
      : { kind: "unreadable" };
  }

  try {
    const stat = fs.fstatBigInt(fd);
    if (!stat.isFile() || stat.size > BigInt(PRE_EDIT_FILE_LIMIT)) return { kind: "unreadable" };
    if (!verifyOpenedFdConfinement(fd, preStat, stat, realCandidate, realCwd, fs)) return { kind: "outside" };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(Number(stat.size), 4096), 64 * 1024);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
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
      fs.closeSync(fd);
    } catch {}
  }
}

export function normalizeDisplayPath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  if (!cwd || !trimmed || trimmed.includes("\0")) return redactFallbackPath(trimmed);
  try {
    const realCwd = realpathSync.native(cwd);
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realCwd, trimmed);
    if (!isAbsolute(trimmed) && !isInsideRoot(realCwd, candidate)) return redactFallbackPath(trimmed);
    const canonical = canonicalizeWithMissingTail(candidate);
    if (canonical && isInsideRoot(realCwd, canonical.real)) {
      return toPosixRelative(realCwd, canonical.real);
    }
  } catch {}
  return redactFallbackPath(trimmed);
}
