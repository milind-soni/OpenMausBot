import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileInGroupAsync } from "../group-exec.ts";
import { workingCopyState } from "../git/working-copy-state.ts";

export type CleanupResult =
  | { state: "deleted-disposable" }
  | { state: "deleted-archived"; archive: string }
  | { state: "quarantined"; path?: string; reason: string };

export type CleanupOptions = {
  /** The per-user root, containing the common repository and all linked task worktrees. */
  root: string;
  /** The common checkout inside root. Its check includes every linked worktree. */
  repositoryPath: string;
  quarantineDir: string;
  /** An existing archive to validate, or omit to create a restore-verified archive. */
  archivePath?: string;
};

type Entry = { type: "file" | "directory" | "symlink"; digest: string };

function contained(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function manifest(root: string): Promise<Record<string, Entry>> {
  const result: Record<string, Entry> = {};
  async function walk(path: string): Promise<void> {
    const stat = await lstat(path);
    const name = relative(root, path) || ".";
    if (stat.isSymbolicLink()) {
      result[name] = { type: "symlink", digest: await readlink(path) };
      return;
    }
    if (stat.isDirectory()) {
      result[name] = { type: "directory", digest: "" };
      for (const child of (await readdir(path)).sort()) await walk(join(path, child));
      return;
    }
    if (!stat.isFile()) throw new Error("Unsupported filesystem entry.");
    result[name] = { type: "file", digest: createHash("sha256").update(await readFile(path)).digest("hex") };
  }
  await walk(root);
  return result;
}

async function quarantine(path: string, quarantineDir: string, reason: string): Promise<CleanupResult> {
  await mkdir(quarantineDir, { recursive: true, mode: 0o700 });
  if (!existsSync(path)) {
    const marker = join(quarantineDir, `${randomUUID()}.json`);
    await writeFile(marker, JSON.stringify({ resource: path, reason }), { mode: 0o600, flag: "wx" });
    return { state: "quarantined", path: marker, reason };
  }
  const destination = join(quarantineDir, `${randomUUID()}-${basename(path)}`);
  await rename(path, destination);
  return { state: "quarantined", path: destination, reason };
}

async function validateArchive(archive: string, rootName: string): Promise<void> {
  const tar = await import("tar");
  let entries = 0;
  await tar.t({ file: archive, strict: true, preservePaths: false, onReadEntry(entry) {
    const path = entry.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (isAbsolute(path) || path.split("/").includes("..") || path !== rootName && !path.startsWith(`${rootName}/`)) {
      throw new Error("Archive contains a path outside the workspace.");
    }
    entries++;
  } });
  if (!entries) throw new Error("Workspace archive is empty.");
}

async function checkGit(repositoryPath: string): Promise<void> {
  await execFileInGroupAsync("git", [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never",
    "-C", repositoryPath,
    "fsck", "--no-dangling",
  ], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    timeout: 30_000,
    encoding: "utf8",
  });
  await execFileInGroupAsync("git", ["-C", repositoryPath, "rev-parse", "--verify", "HEAD"], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    timeout: 30_000,
    encoding: "utf8",
  });
}

/**
 * Delete only a disposable repository or after the complete per-user root, including .git and linked-worktree metadata,
 * has been restored at its original absolute path and compared with the preserved original. Anything uncertain is moved,
 * never recursively deleted. Existing S3 snapshots are deliberately not accepted as evidence.
 */
export async function cleanupWorkspace(options: CleanupOptions): Promise<CleanupResult> {
  const root = resolve(options.root);
  const repositoryPath = resolve(options.repositoryPath);
  if (!contained(root, repositoryPath) || repositoryPath === root) return quarantine(root, options.quarantineDir, "conflicting repository path");
  if (options.archivePath && contained(root, options.archivePath)) return quarantine(root, options.quarantineDir, "archive inside workspace");
  const state = await workingCopyState(repositoryPath);
  if (state.state === "disposable") {
    await rm(root, { recursive: true });
    return { state: "deleted-disposable" };
  }
  if (state.state !== "has-unpushed-work") {
    const result = await quarantine(root, options.quarantineDir, state.state === "unknown" ? state.detail : state.state);
    if (options.archivePath && existsSync(options.archivePath)) await quarantine(options.archivePath, options.quarantineDir, "archive for quarantined workspace");
    return result;
  }

  const archive = resolve(options.archivePath ?? join(dirname(root), `${basename(root)}-${randomUUID()}.tar`));
  const staging = join(dirname(root), `.${basename(root)}.preserved-${randomUUID()}`);
  let originalMoved = false;
  let restored = false;
  try {
    if (!options.archivePath) {
      const tar = await import("tar");
      await tar.c({ cwd: dirname(root), file: archive, portable: true, strict: true, preservePaths: false }, [basename(root)]);
      await chmod(archive, 0o600);
    }
    await validateArchive(archive, basename(root));
    const before = await manifest(staging).catch(() => null);
    if (before) throw new Error("Preservation staging path already exists.");
    await rename(root, staging);
    originalMoved = true;
    const expected = await manifest(staging);
    const tar = await import("tar");
    restored = true;
    await tar.x({ cwd: dirname(root), file: archive, strict: true, preservePaths: false, umask: 0o077, noChmod: true });
    if (!existsSync(join(repositoryPath, ".git"))) throw new Error("Restored archive has no .git metadata.");
    const actual = await manifest(root);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Restored archive differs from the workspace.");
    await checkGit(repositoryPath);
    await rm(root, { recursive: true });
    restored = false;
    await rm(staging, { recursive: true });
    originalMoved = false;
    return { state: "deleted-archived", archive };
  } catch (error) {
    if (restored) await rm(root, { recursive: true });
    if (originalMoved && existsSync(staging) && !existsSync(root)) await rename(staging, root);
    const reason = error instanceof Error ? error.message : String(error);
    const result = await quarantine(root, options.quarantineDir, `archive restore verification failed: ${reason}`);
    if (existsSync(archive)) await quarantine(archive, options.quarantineDir, "unverified workspace archive");
    return result;
  }
}
