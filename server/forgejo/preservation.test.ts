import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupWorkspace, type PreservationStage } from "./preservation.ts";
import { WorkspaceOperationQueue } from "./operations.ts";

let scratch: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}

async function workspace(name: string): Promise<{ root: string; repositoryPath: string; worktree: string }> {
  const root = join(scratch, name);
  const bare = join(scratch, `${name}-remote.git`);
  const seed = join(scratch, `${name}-seed`);
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
  execFileSync("git", ["init", "--initial-branch=main", seed], { stdio: "ignore" });
  git(seed, "config", "user.name", "Fixture");
  git(seed, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(seed, "README.md"), "project\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-m", "Initial");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "origin", "main");
  await mkdir(root, { recursive: true });
  const repository = join(root, "common");
  const worktree = join(root, "worktrees", "task");
  execFileSync("git", ["clone", bare, repository], { stdio: "ignore" });
  git(repository, "remote", "set-url", "origin", "https://forgejo.invalid/alice/project-workspace.git");
  git(repository, "worktree", "add", "-b", "users/alice/tasks/task", worktree, "origin/main");
  return { root, repositoryPath: repository, worktree };
}

beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), "forgejo-preservation-")); });
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

describe("preservation-aware workspace cleanup", () => {
  it("deletes a clean and fully pushed common repository with its worktrees", async () => {
    const item = await workspace("disposable");
    await expect(cleanupWorkspace({ ...item, quarantineDir: join(scratch, "quarantine") })).resolves.toEqual({ state: "deleted-disposable" });
    expect(existsSync(item.root)).toBe(false);
  });

  it("requires and proves a complete restorable archive before deleting dirty work", async () => {
    const item = await workspace("archive");
    await writeFile(join(item.worktree, "dirty.txt"), "unpushed and untracked\n");
    const result = await cleanupWorkspace({ ...item, quarantineDir: join(scratch, "quarantine") });
    if (result.state !== "deleted-archived") throw new Error(`Expected a verified archive: ${JSON.stringify(result)}`);
    const archive = result.archive;
    expect(existsSync(item.root)).toBe(false);

    const tar = await import("tar");
    await tar.x({ cwd: scratch, file: archive, strict: true, preservePaths: false });
    expect(await readFile(join(item.worktree, "dirty.txt"), "utf8")).toBe("unpushed and untracked\n");
    expect(existsSync(join(item.repositoryPath, ".git"))).toBe(true);
    expect(existsSync(join(item.worktree, ".git"))).toBe(true);
    git(item.repositoryPath, "fsck", "--no-dangling");
    expect(gitHead(item.worktree)).toBe(gitHead(item.repositoryPath));
  });

  it("quarantines the original and a corrupt archive without deleting dirty data", async () => {
    const item = await workspace("corrupt");
    await writeFile(join(item.worktree, "dirty.txt"), "still here\n");
    const archive = join(scratch, "corrupt.tar");
    await writeFile(archive, "not a tar archive");
    const result = await cleanupWorkspace({ ...item, archivePath: archive, quarantineDir: join(scratch, "quarantine") });
    if (result.state !== "quarantined") throw new Error("Expected quarantine.");
    expect(await readFile(join(result.path!, "worktrees", "task", "dirty.txt"), "utf8")).toBe("still here\n");
    expect(existsSync(item.root)).toBe(false);
    expect((await readdir(join(scratch, "quarantine"))).length).toBe(2);
  });

  it("quarantines a corrupt Git repository without deleting its worktree", async () => {
    const item = await workspace("corrupt-repository");
    await writeFile(join(item.worktree, "dirty.txt"), "preserve corrupt repository\n");
    await writeFile(join(item.repositoryPath, ".git", "HEAD"), "not a valid head\n");
    const result = await cleanupWorkspace({ ...item, quarantineDir: join(scratch, "q-corrupt-repository") });
    if (result.state !== "quarantined") throw new Error("Expected quarantine.");
    expect(await readFile(join(result.path!, "worktrees", "task", "dirty.txt"), "utf8")).toBe("preserve corrupt repository\n");
  });

  it("quarantines unknown, missing, and conflicting resources", async () => {
    const unknown = join(scratch, "unknown");
    await mkdir(unknown);
    await writeFile(join(unknown, "data"), "preserve");
    const first = await cleanupWorkspace({ root: unknown, repositoryPath: join(unknown, "common"), quarantineDir: join(scratch, "q") });
    if (first.state !== "quarantined") throw new Error("Expected quarantine.");
    expect(await readFile(join(first.path!, "data"), "utf8")).toBe("preserve");

    const missing = await cleanupWorkspace({ root: join(scratch, "missing"), repositoryPath: join(scratch, "missing", "common"), quarantineDir: join(scratch, "q") });
    if (missing.state !== "quarantined") throw new Error("Expected quarantine.");
    expect(await readFile(missing.path!, "utf8")).toContain("missing");

    const conflict = await workspace("conflict");
    const third = await cleanupWorkspace({ root: conflict.root, repositoryPath: conflict.root, quarantineDir: join(scratch, "q") });
    expect(third).toMatchObject({ state: "quarantined", reason: "conflicting repository path" });
    if (third.state !== "quarantined") throw new Error("Expected quarantine.");
    expect(existsSync(join(third.path!, "common", ".git"))).toBe(true);
  });

  it.each<PreservationStage>(["archived", "original-moved", "restored", "restored-deleted", "original-deleted"])("recovers or preserves the backup after interruption at %s", async stage => {
    const item = await workspace(`crash-${stage}`);
    await writeFile(join(item.worktree, "dirty.txt"), `preserved through ${stage}\n`);
    const quarantineDir = join(scratch, `q-${stage}`);
    await expect(cleanupWorkspace({ ...item, quarantineDir, interruptAfter: stage })).rejects.toThrow("Preservation interrupted");
    const archive = join(scratch, `.crash-${stage}.preserved.tar`);
    expect(existsSync(archive)).toBe(true);
    const recovered = await cleanupWorkspace({ ...item, quarantineDir });
    if (stage !== "original-deleted") expect(recovered).toMatchObject({ state: "deleted-archived" });
    else expect(recovered).toMatchObject({ state: "quarantined" });
    expect(existsSync(archive)).toBe(true);
    const tar = await import("tar");
    await tar.x({ cwd: scratch, file: archive, strict: true, preservePaths: false });
    expect(await readFile(join(item.worktree, "dirty.txt"), "utf8")).toBe(`preserved through ${stage}\n`);
    git(item.repositoryPath, "fsck", "--no-dangling");
  });

  it("serializes cleanup behind an active writer and archives the completed write", async () => {
    const item = await workspace("serialized");
    await writeFile(join(item.worktree, "dirty.txt"), "before writer\n");
    const operations = new WorkspaceOperationQueue();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writer = operations.run(item.root, async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      await gate;
      await writeFile(join(item.worktree, "dirty.txt"), "completed writer\n");
    });
    const cleaned = cleanupWorkspace({ ...item, quarantineDir: join(scratch, "q-serialized"), operations });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(existsSync(item.root)).toBe(true);
    release();
    await writer;
    const result = await cleaned;
    if (result.state !== "deleted-archived") throw new Error("Expected a verified archive.");
    const tar = await import("tar");
    await tar.x({ cwd: scratch, file: result.archive, strict: true, preservePaths: false });
    expect(await readFile(join(item.worktree, "dirty.txt"), "utf8")).toBe("completed writer\n");
  });

  it("refuses a cross-filesystem quarantine without moving or deleting the original", async () => {
    const item = await workspace("cross-device");
    await writeFile(join(item.worktree, "dirty.txt"), "must remain\n");
    const quarantineDir = await mkdtemp(join("/dev/shm", "omb-quarantine-"));
    try {
      if ((await stat(scratch)).dev === (await stat(quarantineDir)).dev) return;
      const result = await cleanupWorkspace({ ...item, quarantineDir });
      expect(result).toMatchObject({ state: "quarantined", reason: expect.stringContaining("same filesystem") });
      expect(result.state === "quarantined" && result.path).toBeUndefined();
      expect(await readFile(join(item.worktree, "dirty.txt"), "utf8")).toBe("must remain\n");
    } finally {
      await rm(quarantineDir, { recursive: true, force: true });
    }
  });
});

function gitHead(cwd: string): string {
  return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}
