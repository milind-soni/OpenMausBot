import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isDisposable, workingCopyState, type WorkingCopyOptions, type WorkingCopyState } from "../git/working-copy-state.ts";
import {
  validateParallelBatch,
  validateSiblingWorktreePath,
  type ExistingWorktreeInfo,
  type GuardErrorCode,
  type GuardPlatform,
  type GuardViolation,
  type NormalizedTaskIsolationPlan,
  type ParallelGuardBatchInput,
} from "./parallel-worktree-guard.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_GIT_TIMEOUT_MS = 15_000;

export interface GitCommandRunner {
  (args: readonly string[], options: { cwd: string; timeoutMs: number }): Promise<{ stdout: string; stderr: string }>;
}

export interface LifecycleDeps {
  readonly runGit?: GitCommandRunner;
  readonly pathExists?: (targetPath: string) => boolean;
  readonly realpath?: (targetPath: string) => string;
  readonly inspectWorkingCopy?: (folder: string, options?: WorkingCopyOptions) => Promise<WorkingCopyState>;
  readonly gitTimeoutMs?: number;
}

export interface ProvisionResult {
  readonly ok: boolean;
  readonly plans: readonly NormalizedTaskIsolationPlan[];
  readonly createdWorktrees: readonly { taskId: string; worktreePath: string; branchName: string }[];
  readonly violations: readonly GuardViolation[];
  readonly failedTaskId?: string;
  readonly rolledBackTaskIds?: readonly string[];
  readonly rollbackErrors?: readonly { taskId: string; error: string }[];
}

export interface CleanupTarget {
  readonly taskId: string;
  readonly worktreePath: string;
  readonly branchName?: string;
}

export interface CleanupItemResult {
  readonly taskId: string;
  readonly worktreePath: string;
  readonly status: "removed" | "refused" | "failed";
  readonly code?: GuardErrorCode;
  readonly workingCopyState?: WorkingCopyState;
  readonly branchDeleted?: boolean;
  readonly message: string;
}

export interface CleanupResult {
  readonly ok: boolean;
  readonly items: readonly CleanupItemResult[];
}

const defaultRunGit: GitCommandRunner = async (args, { cwd, timeoutMs }) => {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat" },
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

function parseWorktreeListPorcelain(stdout: string): ExistingWorktreeInfo[] {
  const results: ExistingWorktreeInfo[] = [];
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  const flush = () => {
    if (currentPath) {
      results.push(currentBranch ? { worktreePath: currentPath, branchName: currentBranch } : { worktreePath: currentPath });
    }
    currentPath = undefined;
    currentBranch = undefined;
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length).trim();
    else if (line.startsWith("branch refs/heads/")) currentBranch = line.slice("branch refs/heads/".length).trim();
  }
  flush();
  return results;
}

function errorText(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) {
    return err.stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}

function verifyRealParentSibling(repoRoot: string, targetPath: string, realpath: (p: string) => string): boolean {
  try {
    const realRepoParent = realpath(path.dirname(repoRoot));
    const realTargetParent = realpath(path.dirname(targetPath));
    return realRepoParent.toLowerCase() === realTargetParent.toLowerCase();
  } catch {
    return true;
  }
}

export async function provisionParallelWorktrees(
  input: ParallelGuardBatchInput,
  deps: LifecycleDeps = {},
): Promise<ProvisionResult> {
  const runGit = deps.runGit ?? defaultRunGit;
  const pathExists = deps.pathExists ?? existsSync;
  const realpath = deps.realpath ?? ((p: string) => realpathSync(p));
  const timeoutMs = deps.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  let existingWorktrees: ExistingWorktreeInfo[] = [...(input.existingWorktrees ?? [])];
  let existingLocalBranches: string[] = [...(input.existingLocalBranches ?? [])];

  try {
    const [wtOut, brOut] = await Promise.all([
      runGit(["worktree", "list", "--porcelain"], { cwd: input.repoRoot, timeoutMs }),
      runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: input.repoRoot, timeoutMs }),
    ]);
    existingWorktrees = [...existingWorktrees, ...parseWorktreeListPorcelain(wtOut.stdout)];
    existingLocalBranches = [...existingLocalBranches, ...brOut.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)];
  } catch (err) {
    return {
      ok: false,
      plans: [],
      createdWorktrees: [],
      violations: [{ code: "GIT_INSPECTION_FAILED", taskId: "<batch>", field: "repoRoot", value: input.repoRoot, message: errorText(err) }],
    };
  }

  const guard = validateParallelBatch({ ...input, existingWorktrees, existingLocalBranches });
  if (!guard.ok) {
    return { ok: false, plans: [], createdWorktrees: [], violations: guard.violations };
  }

  const diskViolations: GuardViolation[] = [];
  for (const plan of guard.plans) {
    if (pathExists(plan.worktreePath)) {
      diskViolations.push({
        code: "WORKTREE_ALREADY_EXISTS",
        taskId: plan.taskId,
        field: "worktreePath",
        value: plan.worktreePath,
        message: `Worktree directory already exists on disk: '${plan.worktreePath}'`,
      });
    } else if (!verifyRealParentSibling(input.repoRoot, plan.worktreePath, realpath)) {
      diskViolations.push({
        code: "WORKTREE_NOT_SIBLING",
        taskId: plan.taskId,
        field: "worktreePath",
        value: plan.worktreePath,
        message: `Resolved parent directory of worktree escapes repoRoot parent: '${plan.worktreePath}'`,
      });
    }
  }
  if (diskViolations.length > 0) {
    return { ok: false, plans: [], createdWorktrees: [], violations: diskViolations };
  }

  const created: { taskId: string; worktreePath: string; branchName: string }[] = [];
  for (const plan of guard.plans) {
    try {
      await runGit(["worktree", "add", "-b", plan.branchName, plan.worktreePath, plan.baseRef], {
        cwd: input.repoRoot,
        timeoutMs,
      });
      created.push({ taskId: plan.taskId, worktreePath: plan.worktreePath, branchName: plan.branchName });
    } catch (err) {
      const rolledBackTaskIds: string[] = [];
      const rollbackErrors: { taskId: string; error: string }[] = [];
      for (let i = created.length - 1; i >= 0; i--) {
        const item = created[i]!;
        try {
          await runGit(["worktree", "remove", "--force", item.worktreePath], { cwd: input.repoRoot, timeoutMs });
          await runGit(["branch", "-D", item.branchName], { cwd: input.repoRoot, timeoutMs });
          rolledBackTaskIds.push(item.taskId);
        } catch (rbErr) {
          rollbackErrors.push({ taskId: item.taskId, error: errorText(rbErr) });
        }
      }
      try {
        await runGit(["worktree", "prune"], { cwd: input.repoRoot, timeoutMs });
      } catch {
        // best-effort prune after rollback
      }
      return {
        ok: false,
        plans: [],
        createdWorktrees: [],
        failedTaskId: plan.taskId,
        rolledBackTaskIds,
        rollbackErrors,
        violations: [{ code: "PROVISION_FAILED", taskId: plan.taskId, field: "worktreePath", value: plan.worktreePath, message: errorText(err) }],
      };
    }
  }

  return { ok: true, plans: guard.plans, createdWorktrees: created, violations: [] };
}

export async function cleanupParallelWorktrees(
  options: {
    readonly repoRoot: string;
    readonly targets: readonly CleanupTarget[];
    readonly force?: boolean;
    readonly deleteBranch?: boolean;
    readonly platform?: GuardPlatform;
  },
  deps: LifecycleDeps = {},
): Promise<CleanupResult> {
  const runGit = deps.runGit ?? defaultRunGit;
  const inspectWorkingCopy = deps.inspectWorkingCopy ?? workingCopyState;
  const realpath = deps.realpath ?? ((p: string) => realpathSync(p));
  const timeoutMs = deps.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const platform = options.platform ?? (process.platform === "win32" ? "win32" : "posix");
  const items: CleanupItemResult[] = [];

  for (const target of options.targets) {
    const check = validateSiblingWorktreePath(options.repoRoot, target.worktreePath, platform);
    if (!check.ok) {
      items.push({ taskId: target.taskId, worktreePath: target.worktreePath, status: "refused", code: check.code, message: check.message });
      continue;
    }
    if (!verifyRealParentSibling(options.repoRoot, target.worktreePath, realpath)) {
      items.push({ taskId: target.taskId, worktreePath: target.worktreePath, status: "refused", code: "WORKTREE_NOT_SIBLING", message: "Worktree parent does not match repoRoot parent" });
      continue;
    }
    if (options.force !== true) {
      const state = await inspectWorkingCopy(target.worktreePath, { timeoutMs });
      if (!isDisposable(state)) {
        const code: GuardErrorCode = state.state === "has-unpushed-work" ? "CLEANUP_REFUSED_UNPUSHED_WORK" : "CLEANUP_REFUSED_UNKNOWN_STATE";
        const detail =
          state.state === "has-unpushed-work"
            ? state.reasons.map((r) => `${r.kind}: ${r.detail}`).join("; ")
            : state.state === "unknown"
              ? state.detail
              : "target is not a git repository";
        items.push({ taskId: target.taskId, worktreePath: target.worktreePath, status: "refused", code, workingCopyState: state, message: detail });
        continue;
      }
    }
    try {
      const removeArgs = options.force ? ["worktree", "remove", "--force", target.worktreePath] : ["worktree", "remove", target.worktreePath];
      await runGit(removeArgs, { cwd: options.repoRoot, timeoutMs });
      let branchDeleted = false;
      if (options.deleteBranch && target.branchName) {
        await runGit(["branch", options.force ? "-D" : "-d", target.branchName], { cwd: options.repoRoot, timeoutMs });
        branchDeleted = true;
      }
      items.push({ taskId: target.taskId, worktreePath: target.worktreePath, status: "removed", branchDeleted, message: "Worktree removed" });
    } catch (err) {
      items.push({ taskId: target.taskId, worktreePath: target.worktreePath, status: "failed", code: "CLEANUP_FAILED", message: errorText(err) });
    }
  }

  return { ok: items.every((item) => item.status === "removed"), items };
}
