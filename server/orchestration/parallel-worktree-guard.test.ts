import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeOwnedWritePath,
  parseParallelGuardManifest,
  validateFeatureBranchName,
  validateParallelBatch,
  validateSiblingWorktreePath,
} from "./parallel-worktree-guard.ts";
import { cleanupParallelWorktrees, provisionParallelWorktrees } from "./parallel-worktree-lifecycle.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function createTempGitFixture(): { baseDir: string; repoRoot: string; bareRemote: string } {
  const baseDir = makeTempDir("pwg-git-");
  const bareRemote = path.join(baseDir, "remote.git");
  const repoRoot = path.join(baseDir, "repo");
  git(baseDir, ["init", "--bare", bareRemote]);
  git(baseDir, ["clone", bareRemote, repoRoot]);
  git(repoRoot, ["checkout", "-b", "main"]);
  writeFileSync(path.join(repoRoot, "README.md"), "# fixture\n", "utf8");
  git(repoRoot, ["add", "README.md"]);
  git(repoRoot, ["commit", "-m", "init"]);
  git(repoRoot, ["push", "-u", "origin", "main"]);
  return { baseDir, repoRoot, bareRemote };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parallel-worktree-guard (T01-T14)", () => {
  it("T01: allows 3 parallel sibling tasks with distinct branches, mutex paths, and deterministic ports", () => {
    const res = validateParallelBatch({
      repoRoot: "/workspace/OpenMausBot",
      platform: "posix",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/workspace/wt-a", branchName: "feat/a", ownedWritePaths: ["server/a.ts"] },
        { taskId: "task-2", botId: "dev", worktreePath: "/workspace/wt-b", branchName: "fix/b", ownedWritePaths: ["server/ab.ts"] },
        { taskId: "task-3", botId: "dev", worktreePath: "/workspace/wt-c", branchName: "refactor/c", ownedWritePaths: ["server/b/"] },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plans).toHaveLength(3);
    expect(res.plans.map((p) => p.testIsolation.port)).toEqual([41000, 41001, 41002]);
    expect(res.plans[0]!.testIsolation.envHints.MAUSBOT_WORKTREE_PORT).toBe("41000");
    expect(res.plans[2]!.normalizedOwnedPaths).toEqual(["server/b"]);
  });

  it("T02: detects exact conflict under Windows case-insensitive & slash normalization", () => {
    const res = validateParallelBatch({
      repoRoot: "C:\\Projects\\OpenMausBot",
      platform: "win32",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "C:\\Projects\\wt-1", branchName: "feat/one", ownedWritePaths: ["Server\\Orchestration\\Guard.ts"] },
        { taskId: "task-2", botId: "dev", worktreePath: "C:\\Projects\\wt-2", branchName: "feat/two", ownedWritePaths: ["server/orchestration/guard.ts"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "OWNED_PATH_CONFLICT_EXACT", taskId: "task-2", conflictingTaskId: "task-1" }),
      ]),
    );
  });

  it("T03: preserves case sensitivity on POSIX", () => {
    const res = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/one", ownedWritePaths: ["server/A.ts"] },
        { taskId: "task-2", botId: "dev", worktreePath: "/repo/wt-2", branchName: "feat/two", ownedWritePaths: ["server/a.ts"] },
      ],
    });
    expect(res.ok).toBe(true);
  });

  it("T04: catches directory prefix containment even with interleaved '-' sibling (segment-tuple sort)", () => {
    const res = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/one", ownedWritePaths: ["server/a/"] },
        { taskId: "task-2", botId: "dev", worktreePath: "/repo/wt-2", branchName: "feat/two", ownedWritePaths: ["server/a-b.ts"] },
        { taskId: "task-3", botId: "dev", worktreePath: "/repo/wt-3", branchName: "feat/three", ownedWritePaths: ["server/a/x.ts"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations.some((v) => v.code === "OWNED_PATH_CONFLICT_PREFIX")).toBe(true);
  });

  it("T05: catches directory prefix containment without trailing slash", () => {
    const res = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/one", ownedWritePaths: ["server/a"] },
        { taskId: "task-2", botId: "dev", worktreePath: "/repo/wt-2", branchName: "feat/two", ownedWritePaths: ["server/a/nested/y.ts"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations.some((v) => v.code === "OWNED_PATH_CONFLICT_PREFIX")).toBe(true);
  });

  it("T06: catches duplicate and overlapping ownedWritePaths within the same task", () => {
    const dup = validateParallelBatch({
      repoRoot: "C:\\Projects\\OpenMausBot",
      platform: "win32",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "C:\\Projects\\wt-1", branchName: "feat/one", ownedWritePaths: ["server/x.ts", "server\\x.ts"] },
      ],
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.violations.some((v) => v.code === "OWNED_PATH_DUPLICATE_IN_TASK")).toBe(true);

    const overlap = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/one", ownedWritePaths: ["server/a/", "server/a/b.ts"] },
      ],
    });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.violations.some((v) => v.code === "OWNED_PATH_OVERLAP_IN_TASK")).toBe(true);
  });

  it("T07: rejects traversal, absolute, glob, repo-root, .git, and Windows reserved device names", () => {
    expect(normalizeOwnedWritePath("../escape.ts", "posix")).toMatchObject({ ok: false, code: "OWNED_PATH_TRAVERSAL" });
    expect(normalizeOwnedWritePath("C:\\abs\\x.ts", "win32")).toMatchObject({ ok: false, code: "OWNED_PATH_ABSOLUTE_FORBIDDEN" });
    expect(normalizeOwnedWritePath("/etc/passwd", "posix")).toMatchObject({ ok: false, code: "OWNED_PATH_ABSOLUTE_FORBIDDEN" });
    expect(normalizeOwnedWritePath("server/**/*.ts", "posix")).toMatchObject({ ok: false, code: "OWNED_PATH_GLOB_FORBIDDEN" });
    expect(normalizeOwnedWritePath(".", "posix")).toMatchObject({ ok: false, code: "OWNED_PATH_REPO_ROOT_FORBIDDEN" });
    expect(normalizeOwnedWritePath(".git/config", "posix")).toMatchObject({ ok: false, code: "OWNED_PATH_GIT_METADATA_FORBIDDEN" });
    expect(normalizeOwnedWritePath("server/CON.ts", "win32")).toMatchObject({ ok: false, code: "OWNED_PATH_INVALID" });
  });

  it("T08: rejects empty ownedWritePaths", () => {
    const res = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      tasks: [{ taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/one", ownedWritePaths: [] }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.violations.some((v) => v.code === "OWNED_PATHS_EMPTY")).toBe(true);
  });

  it("T09: rejects worktree equal to, nested in, or containing repoRoot", () => {
    expect(validateSiblingWorktreePath("/repo/OpenMausBot", "/repo/OpenMausBot", "posix")).toMatchObject({ ok: false, code: "WORKTREE_EQUALS_REPO_ROOT" });
    expect(validateSiblingWorktreePath("/repo/OpenMausBot", "/repo/OpenMausBot/sub-wt", "posix")).toMatchObject({ ok: false, code: "WORKTREE_NESTED_IN_REPO" });
    expect(validateSiblingWorktreePath("/repo/OpenMausBot", "/repo", "posix")).toMatchObject({ ok: false, code: "WORKTREE_CONTAINS_REPO" });
  });

  it("T10: rejects worktree traversal, non-sibling, and Windows drive-relative paths", () => {
    expect(validateSiblingWorktreePath("/repo/OpenMausBot", "/repo/OpenMausBot/../wt-a", "posix")).toMatchObject({ ok: false, code: "WORKTREE_PATH_TRAVERSAL" });
    expect(validateSiblingWorktreePath("C:\\Projects\\OpenMausBot", "C:\\OtherDir\\wt-a", "win32")).toMatchObject({ ok: false, code: "WORKTREE_NOT_SIBLING" });
    expect(validateSiblingWorktreePath("C:\\Projects\\OpenMausBot", "\\wt-a", "win32")).toMatchObject({ ok: false, code: "WORKTREE_PATH_NOT_ABSOLUTE" });
    expect(validateSiblingWorktreePath("C:\\Projects\\OpenMausBot", "C:wt-a", "win32")).toMatchObject({ ok: false, code: "WORKTREE_PATH_NOT_ABSOLUTE" });
  });

  it("T11: rejects duplicate worktree in batch, activeTasks, and existingWorktrees", () => {
    const res = validateParallelBatch({
      repoRoot: "C:\\Projects\\OpenMausBot",
      platform: "win32",
      activeTasks: [{ taskId: "act-1", botId: "dev", worktreePath: "C:\\Projects\\wt-act", branchName: "feat/act", ownedWritePaths: ["server/act.ts"] }],
      existingWorktrees: [{ worktreePath: "C:\\Projects\\wt-reg" }],
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "C:\\Projects\\wt-dup", branchName: "feat/a", ownedWritePaths: ["server/a.ts"] },
        { taskId: "task-2", botId: "dev", worktreePath: "C:\\Projects\\WT-DUP", branchName: "feat/b", ownedWritePaths: ["server/b.ts"] },
        { taskId: "task-3", botId: "dev", worktreePath: "C:\\Projects\\wt-act", branchName: "feat/c", ownedWritePaths: ["server/c.ts"] },
        { taskId: "task-4", botId: "dev", worktreePath: "C:\\Projects\\wt-reg", branchName: "feat/d", ownedWritePaths: ["server/d.ts"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("WORKTREE_DUPLICATE");
    expect(codes).toContain("WORKTREE_CONFLICT_ACTIVE");
    expect(codes).toContain("WORKTREE_ALREADY_REGISTERED");
  });

  it("T12: rejects forbidden branch names, disallowed prefixes, and invalid git ref formats", () => {
    expect(validateFeatureBranchName("main")).toMatchObject({ ok: false, code: "BRANCH_FORBIDDEN_NAME" });
    expect(validateFeatureBranchName("master")).toMatchObject({ ok: false, code: "BRANCH_FORBIDDEN_NAME" });
    expect(validateFeatureBranchName("HEAD")).toMatchObject({ ok: false, code: "BRANCH_FORBIDDEN_NAME" });
    expect(validateFeatureBranchName("release/v1")).toMatchObject({ ok: false, code: "BRANCH_PREFIX_NOT_ALLOWED" });
    expect(validateFeatureBranchName("Feat/upper-prefix")).toMatchObject({ ok: false, code: "BRANCH_PREFIX_NOT_ALLOWED" });
    expect(validateFeatureBranchName("feat/")).toMatchObject({ ok: false, code: "BRANCH_INVALID_FORMAT" });
    expect(validateFeatureBranchName("feat/a..b")).toMatchObject({ ok: false, code: "BRANCH_INVALID_FORMAT" });
    expect(validateFeatureBranchName("feat/bad.lock")).toMatchObject({ ok: false, code: "BRANCH_INVALID_FORMAT" });
  });

  it("T13: rejects duplicate branches case-insensitively across batch, activeTasks, and existingLocalBranches", () => {
    const res = validateParallelBatch({
      repoRoot: "/repo/OpenMausBot",
      platform: "posix",
      activeTasks: [{ taskId: "act-1", botId: "dev", worktreePath: "/repo/wt-act", branchName: "feat/active", ownedWritePaths: ["server/act.ts"] }],
      existingLocalBranches: ["fix/already"],
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: "/repo/wt-1", branchName: "feat/Auth", ownedWritePaths: ["server/a.ts"] },
        { taskId: "task-2", botId: "dev", worktreePath: "/repo/wt-2", branchName: "feat/auth", ownedWritePaths: ["server/b.ts"] },
        { taskId: "task-3", botId: "dev", worktreePath: "/repo/wt-3", branchName: "feat/ACTIVE", ownedWritePaths: ["server/c.ts"] },
        { taskId: "task-4", botId: "dev", worktreePath: "/repo/wt-4", branchName: "fix/already", ownedWritePaths: ["server/d.ts"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("BRANCH_DUPLICATE");
    expect(codes).toContain("BRANCH_CONFLICT_ACTIVE");
    expect(codes).toContain("BRANCH_ALREADY_EXISTS");
  });

  it("T14: parses snake_case manifest and rejects conflicting dual camel+snake fields", () => {
    const ok = parseParallelGuardManifest({
      repo_root: "/repo/OpenMausBot",
      tasks: [
        {
          task_id: "task-1",
          bot_id: "dev",
          worktree_path: "/repo/wt-1",
          branch_name: "feat/one",
          owned_write_paths: ["server/a.ts"],
        },
      ],
    });
    expect(ok.ok).toBe(true);

    const bad = parseParallelGuardManifest({
      repoRoot: "/repo/A",
      repo_root: "/repo/B",
      tasks: [],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.violations[0]?.code).toBe("BATCH_INVALID_SCHEMA");
  });
});

describe("parallel-worktree-lifecycle & CLI (T15-T18)", () => {
  it("T15: provisions 2 real sibling git worktrees in a temporary repo", async () => {
    const { baseDir, repoRoot } = createTempGitFixture();
    const wt1 = path.join(baseDir, "wt-1");
    const wt2 = path.join(baseDir, "wt-2");

    const res = await provisionParallelWorktrees({
      repoRoot,
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: wt1, branchName: "feat/one", ownedWritePaths: ["server/a.ts"], baseRef: "origin/main" },
        { taskId: "task-2", botId: "dev", worktreePath: wt2, branchName: "fix/two", ownedWritePaths: ["server/b.ts"], baseRef: "origin/main" },
      ],
    });
    expect(res.ok).toBe(true);
    expect(existsSync(wt1)).toBe(true);
    expect(existsSync(wt2)).toBe(true);
    expect(res.createdWorktrees).toHaveLength(2);
  });

  it("T16: atomically rolls back already-created worktree and branch when a later task fails", async () => {
    const { baseDir, repoRoot } = createTempGitFixture();
    const wt1 = path.join(baseDir, "wt-1");
    const wt2 = path.join(baseDir, "wt-2");

    const res = await provisionParallelWorktrees({
      repoRoot,
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: wt1, branchName: "feat/ok-one", ownedWritePaths: ["server/a.ts"], baseRef: "origin/main" },
        { taskId: "task-2", botId: "dev", worktreePath: wt2, branchName: "feat/bad-ref", ownedWritePaths: ["server/b.ts"], baseRef: "origin/nonexistent-ref" },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.failedTaskId).toBe("task-2");
    expect(res.rolledBackTaskIds).toEqual(["task-1"]);
    expect(res.violations[0]?.code).toBe("PROVISION_FAILED");
    expect(existsSync(wt1)).toBe(false);
    const branches = git(repoRoot, ["branch", "--list", "feat/ok-one"]).trim();
    expect(branches).toBe("");
  });

  it("T17: refuses cleanup on uncommitted work via workingCopyState and removes with force: true", async () => {
    const { baseDir, repoRoot } = createTempGitFixture();
    const wt1 = path.join(baseDir, "wt-clean");

    const prov = await provisionParallelWorktrees({
      repoRoot,
      tasks: [
        { taskId: "task-1", botId: "dev", worktreePath: wt1, branchName: "feat/cleanup-test", ownedWritePaths: ["server/a.ts"], baseRef: "origin/main" },
      ],
    });
    expect(prov.ok).toBe(true);
    writeFileSync(path.join(wt1, "dirty.txt"), "uncommitted\n", "utf8");

    const refused = await cleanupParallelWorktrees({
      repoRoot,
      targets: [{ taskId: "task-1", worktreePath: wt1, branchName: "feat/cleanup-test" }],
      force: false,
    });
    expect(refused.ok).toBe(false);
    expect(refused.items[0]?.status).toBe("refused");
    expect(refused.items[0]?.code).toBe("CLEANUP_REFUSED_UNPUSHED_WORK");
    expect(existsSync(wt1)).toBe(true);

    const forced = await cleanupParallelWorktrees({
      repoRoot,
      targets: [{ taskId: "task-1", worktreePath: wt1, branchName: "feat/cleanup-test" }],
      force: true,
      deleteBranch: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.items[0]?.status).toBe("removed");
    expect(forced.items[0]?.branchDeleted).toBe(true);
    expect(existsSync(wt1)).toBe(false);
  });

  it("T18: headless CLI exits 0 on valid manifest and 2 on conflict with structured JSON", () => {
    const dir = makeTempDir("pwg-cli-");
    const okPath = path.join(dir, "ok.json");
    const badPath = path.join(dir, "bad.json");
    const cliPath = path.resolve(process.cwd(), "scripts/parallel-worktree-guard.ts");

    writeFileSync(
      okPath,
      JSON.stringify({
        repo_root: "/repo/OpenMausBot",
        platform: "posix",
        tasks: [
          { task_id: "t1", bot_id: "dev", worktree_path: "/repo/wt-1", branch_name: "feat/a", owned_write_paths: ["server/a.ts"] },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      badPath,
      JSON.stringify({
        repo_root: "/repo/OpenMausBot",
        platform: "posix",
        tasks: [
          { task_id: "t1", bot_id: "dev", worktree_path: "/repo/wt-1", branch_name: "feat/a", owned_write_paths: ["server/a/"] },
          { task_id: "t2", bot_id: "dev", worktree_path: "/repo/wt-2", branch_name: "feat/b", owned_write_paths: ["server/a/x.ts"] },
        ],
      }),
      "utf8",
    );

    const okOut = execFileSync(process.execPath, ["--experimental-strip-types", cliPath, "check", "--manifest", okPath, "--json"], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(JSON.parse(okOut).ok).toBe(true);

    let exitCode = 0;
    let badOut = "";
    try {
      execFileSync(process.execPath, ["--experimental-strip-types", cliPath, "check", "--manifest", badPath, "--json"], {
        encoding: "utf8",
        windowsHide: true,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: string };
      exitCode = e.status ?? -1;
      badOut = String(e.stdout ?? "");
    }
    expect(exitCode).toBe(2);
    const parsedBad = JSON.parse(badOut);
    expect(parsedBad.ok).toBe(false);
    expect(parsedBad.violations[0]?.code).toBe("OWNED_PATH_CONFLICT_PREFIX");
  });
});
