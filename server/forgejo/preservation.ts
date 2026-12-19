import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileInGroupAsync } from "../group-exec.ts";
import { workingCopyState } from "../git/working-copy-state.ts";
import { WorkspaceOperationQueue } from "./operations.ts";

export type CleanupResult =
  | { state: "deleted-disposable" }
  | { state: "deleted-archived"; archive: string }
  | { state: "quarantined"; path?: string; reason: string };

export type PreservationStage = "archived" | "original-moved" | "restored" | "restored-deleted" | "original-deleted";

export type CleanupOptions = {
  /** The per-user root, containing the common repository and all linked task worktrees. */
  root: string;
  /** The common checkout inside root. Its check includes every linked worktree. */
  repositoryPath: string;
  quarantineDir: string;
  /** An existing archive to validate, or omit to create a restore-verified archive. */
  archivePath?: string;
  operations?: WorkspaceOperationQueue;
  interruptAfter?: PreservationStage;
};

type Entry = { type: "file" | "directory" | "symlink"; digest: string };

class PreservationInterrupted extends Error {}

function contained(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function manifest(root: string): Promise<Record<string, Entry>> {
  const result: Record<string, Entry> = {};
  async function walk(path: string): Promise<void> {
    const entry = await lstat(path);
    const name = relative(root, path) || ".";
    if (entry.isSymbolicLink()) {
      result[name] = { type: "symlink", digest: await readlink(path) };
      return;
    }
    if (entry.isDirectory()) {
      result[name] = { type: "directory", digest: "" };
      for (const child of (await readdir(path)).sort()) await walk(join(path, child));
      return;
    }
    if (!entry.isFile()) throw new Error("Unsupported filesystem entry.");
    result[name] = { type: "file", digest: createHash("sha256").update(await readFile(path)).digest("hex") };
  }
  await walk(root);
  return result;
}

async function existingParent(path: string): Promise<string> {
  let candidate = resolve(path);
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) throw new Error("No existing filesystem parent.");
    candidate = parent;
  }
  return candidate;
}

async function quarantine(path: string, quarantineDir: string, reason: string): Promise<CleanupResult> {
  await mkdir(quarantineDir, { recursive: true, mode: 0o700 });
  const source = await existingParent(existsSync(path) ? path : dirname(path));
  if ((await stat(source)).dev !== (await stat(quarantineDir)).dev) {
    return { state: "quarantined", reason: `${reason}; quarantine is not on the same filesystem` };
  }
  if (!existsSync(path)) {
    const marker = join(quarantineDir, `${randomUUID()}.json`);
    await writeFile(marker, JSON.stringify({ resource: path, reason }), { mode: 0o600, flag: "wx" });
    return { state: "quarantined", path: marker, reason };
  }
  const destination = join(quarantineDir, `${randomUUID()}-${basename(path)}`);
  try {
    await rename(path, destination);
    return { state: "quarantined", path: destination, reason };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EXDEV") return { state: "quarantined", reason: `${reason}; quarantine is not on the same filesystem` };
    throw error;
  }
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

async function cleanup(options: CleanupOptions): Promise<CleanupResult> {
  const root = resolve(options.root);
  const repositoryPath = resolve(options.repositoryPath);
  const staging = join(dirname(root), `.${basename(root)}.preserved`);
  const archive = resolve(options.archivePath ?? join(dirname(root), `.${basename(root)}.preserved.tar`));
  const interrupted = (stage: PreservationStage) => {
    if (options.interruptAfter === stage) throw new PreservationInterrupted("Preservation interrupted.");
  };

  await mkdir(options.quarantineDir, { recursive: true, mode: 0o700 });
  const source = await existingParent(existsSync(root) ? root : dirname(root));
  if ((await stat(source)).dev !== (await stat(options.quarantineDir)).dev) {
    return { state: "quarantined", reason: "cleanup requires a same-filesystem quarantine; quarantine is not on the same filesystem" };
  }
  if (existsSync(staging)) {
    if (existsSync(root)) {
      const moved = await quarantine(root, options.quarantineDir, "unverified restored workspace from interrupted cleanup");
      if (existsSync(root)) return moved;
    }
    await rename(staging, root);
  }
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

  let originalMoved = false;
  let restored = false;
  try {
    if (!existsSync(archive)) {
      const tar = await import("tar");
      await tar.c({ cwd: dirname(root), file: archive, portable: true, strict: true, preservePaths: false }, [basename(root)]);
      await chmod(archive, 0o600);
    }
    await validateArchive(archive, basename(root));
    interrupted("archived");
    await rename(root, staging);
    originalMoved = true;
    interrupted("original-moved");
    const expected = await manifest(staging);
    const tar = await import("tar");
    restored = true;
    await tar.x({ cwd: dirname(root), file: archive, strict: true, preservePaths: false, umask: 0o077, noChmod: true });
    if (!existsSync(join(repositoryPath, ".git"))) throw new Error("Restored archive has no .git metadata.");
    const actual = await manifest(root);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Restored archive differs from the workspace.");
    await checkGit(repositoryPath);
    interrupted("restored");
    await rm(root, { recursive: true });
    restored = false;
    interrupted("restored-deleted");
    await rm(staging, { recursive: true });
    originalMoved = false;
    interrupted("original-deleted");
    return { state: "deleted-archived", archive };
  } catch (error) {
    if (error instanceof PreservationInterrupted) throw error;
    if (restored) await rm(root, { recursive: true });
    if (originalMoved && existsSync(staging) && !existsSync(root)) await rename(staging, root);
    const reason = error instanceof Error ? error.message : String(error);
    const result = await quarantine(root, options.quarantineDir, `archive restore verification failed: ${reason}`);
    if (existsSync(archive)) await quarantine(archive, options.quarantineDir, "unverified workspace archive");
    return result;
  }
}

/** Delete only a disposable repository or after a complete restore-verified archive exists. */
export async function cleanupWorkspace(options: CleanupOptions): Promise<CleanupResult> {
  const root = resolve(options.root);
  return options.operations ? options.operations.run(root, () => cleanup(options)) : cleanup(options);
}
