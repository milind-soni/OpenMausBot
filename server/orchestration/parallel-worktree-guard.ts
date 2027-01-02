import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const GUARD_ERROR_CODES = [
  "BATCH_INVALID_SCHEMA",
  "BATCH_EMPTY_TASKS",
  "TASK_ID_DUPLICATE",
  "REPO_ROOT_INVALID",
  "WORKTREE_PATH_INVALID",
  "WORKTREE_PATH_NOT_ABSOLUTE",
  "WORKTREE_PATH_TRAVERSAL",
  "WORKTREE_EQUALS_REPO_ROOT",
  "WORKTREE_NESTED_IN_REPO",
  "WORKTREE_CONTAINS_REPO",
  "WORKTREE_NOT_SIBLING",
  "WORKTREE_DUPLICATE",
  "WORKTREE_CONFLICT_ACTIVE",
  "WORKTREE_ALREADY_REGISTERED",
  "WORKTREE_ALREADY_EXISTS",
  "BRANCH_INVALID_FORMAT",
  "BRANCH_FORBIDDEN_NAME",
  "BRANCH_PREFIX_NOT_ALLOWED",
  "BRANCH_DUPLICATE",
  "BRANCH_CONFLICT_ACTIVE",
  "BRANCH_ALREADY_EXISTS",
  "OWNED_PATHS_EMPTY",
  "OWNED_PATH_INVALID",
  "OWNED_PATH_ABSOLUTE_FORBIDDEN",
  "OWNED_PATH_TRAVERSAL",
  "OWNED_PATH_GLOB_FORBIDDEN",
  "OWNED_PATH_REPO_ROOT_FORBIDDEN",
  "OWNED_PATH_GIT_METADATA_FORBIDDEN",
  "OWNED_PATH_DUPLICATE_IN_TASK",
  "OWNED_PATH_OVERLAP_IN_TASK",
  "OWNED_PATH_CONFLICT_EXACT",
  "OWNED_PATH_CONFLICT_PREFIX",
  "OWNED_PATH_CONFLICT_ACTIVE",
  "GIT_INSPECTION_FAILED",
  "PROVISION_FAILED",
  "CLEANUP_REFUSED_UNPUSHED_WORK",
  "CLEANUP_REFUSED_UNKNOWN_STATE",
  "CLEANUP_FAILED",
] as const;

export type GuardErrorCode = (typeof GUARD_ERROR_CODES)[number];
export type GuardPlatform = "win32" | "posix";

export interface ParallelTaskSpec {
  readonly taskId: string;
  readonly botId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly ownedWritePaths: readonly string[];
  readonly baseRef?: string;
}

export interface ExistingWorktreeInfo {
  readonly worktreePath: string;
  readonly branchName?: string;
}

export interface ParallelGuardBatchInput {
  readonly repoRoot: string;
  readonly tasks: readonly ParallelTaskSpec[];
  readonly activeTasks?: readonly ParallelTaskSpec[];
  readonly existingWorktrees?: readonly ExistingWorktreeInfo[];
  readonly existingLocalBranches?: readonly string[];
  readonly platform?: GuardPlatform;
  readonly testPortBase?: number;
  readonly tempRoot?: string;
}

export interface GuardViolation {
  readonly code: GuardErrorCode;
  readonly taskId: string;
  readonly conflictingTaskId?: string;
  readonly field: "batch" | "repoRoot" | "worktreePath" | "branchName" | "ownedWritePaths";
  readonly value: string;
  readonly conflictingValue?: string;
  readonly message: string;
}

export interface NormalizedTaskIsolationPlan {
  readonly taskId: string;
  readonly botId: string;
  readonly worktreePath: string;
  readonly normalizedWorktreeKey: string;
  readonly branchName: string;
  readonly normalizedBranchKey: string;
  readonly baseRef: string;
  readonly normalizedOwnedPaths: readonly string[];
  readonly testIsolation: {
    readonly port: number;
    readonly baseTempDir: string;
    readonly envHints: Readonly<Record<string, string>>;
  };
}

export type ParallelGuardResult =
  | { readonly ok: true; readonly normalizedRepoRoot: string; readonly plans: readonly NormalizedTaskIsolationPlan[]; readonly violations: readonly [] }
  | { readonly ok: false; readonly normalizedRepoRoot?: string; readonly plans: readonly []; readonly violations: readonly GuardViolation[] };

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const FORBIDDEN_BRANCHES = new Set(["main", "master", "head", "develop", "release"]);
const ALLOWED_BRANCH_PREFIX = /^(feat|fix|refactor)\//;
const GLOB_CHARS = /[*?[\]{}]/;
const BAD_REF_CHARS = /[ ~^:?*[\\]/;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function defaultPlatform(): GuardPlatform {
  return process.platform === "win32" ? "win32" : "posix";
}

function isAbsoluteForPlatform(raw: string, platform: GuardPlatform): boolean {
  if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(raw) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(raw);
  return raw.startsWith("/");
}

function hasInvalidWinSegment(segment: string): boolean {
  return WIN_RESERVED.test(segment) || segment.endsWith(".") || segment.endsWith(" ");
}

function normalizeAbsKey(raw: string, platform: GuardPlatform): string {
  const mod = platform === "win32" ? path.win32 : path.posix;
  const resolved = mod.normalize(raw);
  let key = resolved.replace(/\\/g, "/");
  if (key.length > 1 && !/^[A-Za-z]:\/$/.test(key)) key = key.replace(/\/+$/, "");
  return platform === "win32" ? key.toLowerCase() : key;
}

function parentKey(normKey: string, platform: GuardPlatform): string {
  const mod = platform === "win32" ? path.win32 : path.posix;
  const dir = mod.dirname(normKey).replace(/\\/g, "/");
  if (dir.length > 1 && !/^[A-Za-z]:\/$/.test(dir)) return dir.replace(/\/+$/, "");
  return dir;
}

function pickDualField(
  obj: Record<string, unknown>,
  camel: string,
  snake: string,
  taskId: string,
  violations: GuardViolation[],
): unknown {
  const hasCamel = camel in obj && obj[camel] !== undefined;
  const hasSnake = snake in obj && obj[snake] !== undefined;
  if (hasCamel && hasSnake && JSON.stringify(obj[camel]) !== JSON.stringify(obj[snake])) {
    violations.push({
      code: "BATCH_INVALID_SCHEMA",
      taskId,
      field: "batch",
      value: `${camel}/${snake}`,
      message: `Conflicting values for '${camel}' and '${snake}'`,
    });
  }
  return hasCamel ? obj[camel] : obj[snake];
}

const taskSchema = z.object({
  taskId: z.string().min(1),
  botId: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  ownedWritePaths: z.array(z.string()),
  baseRef: z.string().min(1).optional(),
});

const existingWtSchema = z.object({
  worktreePath: z.string().min(1),
  branchName: z.string().min(1).optional(),
});

const batchSchema = z.object({
  repoRoot: z.string().min(1),
  tasks: z.array(taskSchema),
  activeTasks: z.array(taskSchema).optional(),
  existingWorktrees: z.array(existingWtSchema).optional(),
  existingLocalBranches: z.array(z.string()).optional(),
  platform: z.enum(["win32", "posix"]).optional(),
  testPortBase: z.number().int().min(1024).max(65000).optional(),
  tempRoot: z.string().min(1).optional(),
});

function normalizeRawTask(raw: unknown, idx: number, violations: GuardViolation[]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const o = raw as Record<string, unknown>;
  const tid = typeof o.taskId === "string" ? o.taskId : typeof o.task_id === "string" ? o.task_id : `task[${idx}]`;
  return {
    taskId: pickDualField(o, "taskId", "task_id", tid, violations),
    botId: pickDualField(o, "botId", "bot_id", tid, violations),
    worktreePath: pickDualField(o, "worktreePath", "worktree_path", tid, violations),
    branchName: pickDualField(o, "branchName", "branch_name", tid, violations),
    ownedWritePaths: pickDualField(o, "ownedWritePaths", "owned_write_paths", tid, violations),
    baseRef: pickDualField(o, "baseRef", "base_ref", tid, violations),
  };
}

export function parseParallelGuardManifest(
  raw: unknown,
): { readonly ok: true; readonly data: ParallelGuardBatchInput } | { readonly ok: false; readonly violations: readonly GuardViolation[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      violations: [{ code: "BATCH_INVALID_SCHEMA", taskId: "<batch>", field: "batch", value: String(raw), message: "Manifest must be a JSON object" }],
    };
  }
  const o = raw as Record<string, unknown>;
  const violations: GuardViolation[] = [];
  const rawTasks = o.tasks;
  const rawActive = pickDualField(o, "activeTasks", "active_tasks", "<batch>", violations);
  const rawExisting = pickDualField(o, "existingWorktrees", "existing_worktrees", "<batch>", violations);
  const normalized = {
    repoRoot: pickDualField(o, "repoRoot", "repo_root", "<batch>", violations),
    tasks: Array.isArray(rawTasks) ? rawTasks.map((t, i) => normalizeRawTask(t, i, violations)) : rawTasks,
    activeTasks: Array.isArray(rawActive) ? rawActive.map((t, i) => normalizeRawTask(t, i, violations)) : rawActive,
    existingWorktrees: Array.isArray(rawExisting)
      ? rawExisting.map((w, i) => {
          if (!w || typeof w !== "object" || Array.isArray(w)) return w;
          const wo = w as Record<string, unknown>;
          return {
            worktreePath: pickDualField(wo, "worktreePath", "worktree_path", `existing[${i}]`, violations),
            branchName: pickDualField(wo, "branchName", "branch_name", `existing[${i}]`, violations),
          };
        })
      : rawExisting,
    existingLocalBranches: pickDualField(o, "existingLocalBranches", "existing_local_branches", "<batch>", violations),
    platform: o.platform,
    testPortBase: pickDualField(o, "testPortBase", "test_port_base", "<batch>", violations),
    tempRoot: pickDualField(o, "tempRoot", "temp_root", "<batch>", violations),
  };
  if (violations.length > 0) return { ok: false, violations };
  const parsed = batchSchema.safeParse(normalized);
  if (!parsed.success) {
    return {
      ok: false,
      violations: parsed.error.issues.map((issue) => ({
        code: "BATCH_INVALID_SCHEMA",
        taskId: "<batch>",
        field: "batch",
        value: issue.path.join(".") || "<root>",
        message: issue.message,
      })),
    };
  }
  return { ok: true, data: parsed.data };
}

export function normalizeOwnedWritePath(
  rawPath: string,
  platform: GuardPlatform,
): { readonly ok: true; readonly canonical: string; readonly compareKey: string } | { readonly ok: false; readonly code: GuardErrorCode; readonly message: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || hasControlChar(trimmed)) {
    return { ok: false, code: "OWNED_PATH_INVALID", message: `Invalid owned write path: '${rawPath}'` };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, code: "OWNED_PATH_ABSOLUTE_FORBIDDEN", message: `Owned write path must be repo-relative: '${rawPath}'` };
  }
  if (GLOB_CHARS.test(trimmed)) {
    return { ok: false, code: "OWNED_PATH_GLOB_FORBIDDEN", message: `Glob wildcards are forbidden in owned write path: '${rawPath}'` };
  }
  const rawSegments = trimmed.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    return { ok: false, code: "OWNED_PATH_TRAVERSAL", message: `Path traversal '..' is forbidden: '${rawPath}'` };
  }
  const segments = rawSegments.filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) {
    return { ok: false, code: "OWNED_PATH_REPO_ROOT_FORBIDDEN", message: `Repo root path is forbidden: '${rawPath}'` };
  }
  if (segments.some((seg) => seg.toLowerCase() === ".git")) {
    return { ok: false, code: "OWNED_PATH_GIT_METADATA_FORBIDDEN", message: `Git metadata path is forbidden: '${rawPath}'` };
  }
  if (platform === "win32" && segments.some(hasInvalidWinSegment)) {
    return { ok: false, code: "OWNED_PATH_INVALID", message: `Windows reserved name or trailing dot/space forbidden: '${rawPath}'` };
  }
  const canonical = segments.join("/");
  return { ok: true, canonical, compareKey: platform === "win32" ? canonical.toLowerCase() : canonical };
}

export function validateSiblingWorktreePath(
  repoRoot: string,
  worktreePath: string,
  platform: GuardPlatform,
): { readonly ok: true; readonly compareKey: string } | { readonly ok: false; readonly code: GuardErrorCode; readonly message: string } {
  const raw = worktreePath.trim();
  if (!raw || hasControlChar(raw)) {
    return { ok: false, code: "WORKTREE_PATH_INVALID", message: `Invalid worktree path: '${worktreePath}'` };
  }
  if (raw.split(/[\\/]/).includes("..")) {
    return { ok: false, code: "WORKTREE_PATH_TRAVERSAL", message: `Worktree path must not contain '..': '${worktreePath}'` };
  }
  if (!isAbsoluteForPlatform(raw, platform)) {
    return { ok: false, code: "WORKTREE_PATH_NOT_ABSOLUTE", message: `Worktree path must be absolute for ${platform}: '${worktreePath}'` };
  }
  if (platform === "win32") {
    const stripped = raw.replace(/^[A-Za-z]:[\\/]+/, "").replace(/^\\\\[^\\/]+[\\/][^\\/]+[\\/]?/, "");
    const segs = stripped.split(/[\\/]/).filter(Boolean);
    if (segs.some(hasInvalidWinSegment)) {
      return { ok: false, code: "WORKTREE_PATH_INVALID", message: `Windows reserved segment in worktree path: '${worktreePath}'` };
    }
  }
  const repoKey = normalizeAbsKey(repoRoot, platform);
  const wtKey = normalizeAbsKey(raw, platform);
  if (wtKey === repoKey) {
    return { ok: false, code: "WORKTREE_EQUALS_REPO_ROOT", message: `Worktree path cannot equal repoRoot: '${worktreePath}'` };
  }
  if (wtKey.startsWith(`${repoKey}/`)) {
    return { ok: false, code: "WORKTREE_NESTED_IN_REPO", message: `Worktree path cannot be nested inside repoRoot: '${worktreePath}'` };
  }
  if (repoKey.startsWith(`${wtKey}/`)) {
    return { ok: false, code: "WORKTREE_CONTAINS_REPO", message: `Worktree path cannot contain repoRoot: '${worktreePath}'` };
  }
  if (parentKey(wtKey, platform) !== parentKey(repoKey, platform)) {
    return { ok: false, code: "WORKTREE_NOT_SIBLING", message: `Worktree path must be a direct sibling of repoRoot: '${worktreePath}'` };
  }
  return { ok: true, compareKey: wtKey };
}

export function validateFeatureBranchName(
  branchName: string,
): { readonly ok: true; readonly compareKey: string } | { readonly ok: false; readonly code: GuardErrorCode; readonly message: string } {
  const raw = branchName.trim();
  if (!raw || raw !== branchName || hasControlChar(raw) || BAD_REF_CHARS.test(raw)) {
    return { ok: false, code: "BRANCH_INVALID_FORMAT", message: `Invalid git branch name: '${branchName}'` };
  }
  if (FORBIDDEN_BRANCHES.has(raw.toLowerCase())) {
    return { ok: false, code: "BRANCH_FORBIDDEN_NAME", message: `Protected branch name is forbidden: '${branchName}'` };
  }
  if (!ALLOWED_BRANCH_PREFIX.test(raw)) {
    return { ok: false, code: "BRANCH_PREFIX_NOT_ALLOWED", message: `Branch must start with feat/, fix/, or refactor/: '${branchName}'` };
  }
  const rest = raw.replace(ALLOWED_BRANCH_PREFIX, "");
  if (
    !rest ||
    raw.includes("..") ||
    raw.includes("@{") ||
    raw.includes("//") ||
    raw.endsWith("/") ||
    raw.endsWith(".") ||
    raw.split("/").some((seg) => !seg || seg.startsWith(".") || seg.endsWith(".lock"))
  ) {
    return { ok: false, code: "BRANCH_INVALID_FORMAT", message: `Branch violates git-check-ref-format: '${branchName}'` };
  }
  return { ok: true, compareKey: raw.toLowerCase() };
}

interface PathEntry {
  readonly taskId: string;
  readonly isActive: boolean;
  readonly canonical: string;
  readonly compareKey: string;
  readonly segments: readonly string[];
}

function compareSegmentTuples(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return a.length - b.length;
}

function isStrictPrefix(anc: PathEntry, cur: PathEntry): boolean {
  return cur.segments.length > anc.segments.length && cur.compareKey.startsWith(`${anc.compareKey}/`);
}

function detectPathConflicts(entries: PathEntry[], sameTaskOnly: boolean, violations: GuardViolation[]): void {
  const sorted = [...entries].sort((a, b) => compareSegmentTuples(a.segments, b.segments) || a.taskId.localeCompare(b.taskId));
  const stack: PathEntry[] = [];
  for (const cur of sorted) {
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.compareKey === cur.compareKey || isStrictPrefix(top, cur)) break;
      stack.pop();
    }
    for (const anc of stack) {
      if (sameTaskOnly) {
        const isExact = anc.compareKey === cur.compareKey;
        violations.push({
          code: isExact ? "OWNED_PATH_DUPLICATE_IN_TASK" : "OWNED_PATH_OVERLAP_IN_TASK",
          taskId: cur.taskId,
          field: "ownedWritePaths",
          value: cur.canonical,
          conflictingValue: anc.canonical,
          message: isExact
            ? `Duplicate owned write path '${cur.canonical}' in task '${cur.taskId}'`
            : `Overlapping owned write paths '${anc.canonical}' and '${cur.canonical}' in task '${cur.taskId}'`,
        });
        continue;
      }
      if (anc.taskId === cur.taskId) continue;
      if (anc.isActive && cur.isActive) continue;
      const isExact = anc.compareKey === cur.compareKey;
      const code: GuardErrorCode =
        anc.isActive || cur.isActive
          ? "OWNED_PATH_CONFLICT_ACTIVE"
          : isExact
            ? "OWNED_PATH_CONFLICT_EXACT"
            : "OWNED_PATH_CONFLICT_PREFIX";
      const target = cur.isActive ? anc : cur;
      const other = cur.isActive ? cur : anc;
      violations.push({
        code,
        taskId: target.taskId,
        conflictingTaskId: other.taskId,
        field: "ownedWritePaths",
        value: target.canonical,
        conflictingValue: other.canonical,
        message: `Owned write path '${target.canonical}' (${target.taskId}) conflicts with '${other.canonical}' (${other.taskId})`,
      });
    }
    stack.push(cur);
  }
}

export function validateParallelBatch(input: ParallelGuardBatchInput): ParallelGuardResult {
  const platform = input.platform ?? defaultPlatform();
  const violations: GuardViolation[] = [];
  const rawRepo = input.repoRoot.trim();
  if (!rawRepo || hasControlChar(rawRepo) || rawRepo.split(/[\\/]/).includes("..") || !isAbsoluteForPlatform(rawRepo, platform)) {
    return {
      ok: false,
      plans: [],
      violations: [{ code: "REPO_ROOT_INVALID", taskId: "<batch>", field: "repoRoot", value: input.repoRoot, message: `Invalid absolute repoRoot: '${input.repoRoot}'` }],
    };
  }
  const normalizedRepoRoot = normalizeAbsKey(rawRepo, platform);
  if (input.tasks.length === 0) {
    return {
      ok: false,
      normalizedRepoRoot,
      plans: [],
      violations: [{ code: "BATCH_EMPTY_TASKS", taskId: "<batch>", field: "batch", value: "tasks", message: "At least one task is required" }],
    };
  }

  const seenTaskIds = new Set<string>();
  const seenWorktrees = new Map<string, string>();
  const seenBranches = new Map<string, string>();
  const activeWorktrees = new Map<string, string>();
  const activeBranches = new Map<string, string>();
  const existingWtKeys = new Set<string>();
  const existingBranchKeys = new Set<string>();
  const allPathEntries: PathEntry[] = [];

  for (const wt of input.existingWorktrees ?? []) {
    existingWtKeys.add(normalizeAbsKey(wt.worktreePath, platform));
    if (wt.branchName) existingBranchKeys.add(wt.branchName.toLowerCase());
  }
  for (const br of input.existingLocalBranches ?? []) existingBranchKeys.add(br.toLowerCase());

  for (const act of input.activeTasks ?? []) {
    activeWorktrees.set(normalizeAbsKey(act.worktreePath, platform), act.taskId);
    activeBranches.set(act.branchName.toLowerCase(), act.taskId);
    for (const p of act.ownedWritePaths) {
      const norm = normalizeOwnedWritePath(p, platform);
      if (norm.ok) {
        allPathEntries.push({ taskId: act.taskId, isActive: true, canonical: norm.canonical, compareKey: norm.compareKey, segments: norm.compareKey.split("/") });
      }
    }
  }

  const portBase = input.testPortBase ?? 41000;
  const tempRoot = input.tempRoot ?? os.tmpdir();
  const plans: NormalizedTaskIsolationPlan[] = [];

  for (let i = 0; i < input.tasks.length; i++) {
    const task = input.tasks[i]!;
    if (seenTaskIds.has(task.taskId)) {
      violations.push({ code: "TASK_ID_DUPLICATE", taskId: task.taskId, field: "batch", value: task.taskId, message: `Duplicate taskId '${task.taskId}'` });
    }
    seenTaskIds.add(task.taskId);

    const wtRes = validateSiblingWorktreePath(rawRepo, task.worktreePath, platform);
    let wtKey = "";
    if (!wtRes.ok) {
      violations.push({ code: wtRes.code, taskId: task.taskId, field: "worktreePath", value: task.worktreePath, message: wtRes.message });
    } else {
      wtKey = wtRes.compareKey;
      const dupTask = seenWorktrees.get(wtKey);
      if (dupTask) {
        violations.push({ code: "WORKTREE_DUPLICATE", taskId: task.taskId, conflictingTaskId: dupTask, field: "worktreePath", value: task.worktreePath, message: `Worktree path duplicated with task '${dupTask}'` });
      } else {
        seenWorktrees.set(wtKey, task.taskId);
      }
      const actTask = activeWorktrees.get(wtKey);
      if (actTask) {
        violations.push({ code: "WORKTREE_CONFLICT_ACTIVE", taskId: task.taskId, conflictingTaskId: actTask, field: "worktreePath", value: task.worktreePath, message: `Worktree path conflicts with active task '${actTask}'` });
      }
      if (existingWtKeys.has(wtKey)) {
        violations.push({ code: "WORKTREE_ALREADY_REGISTERED", taskId: task.taskId, field: "worktreePath", value: task.worktreePath, message: `Worktree path is already registered in git` });
      }
    }

    const brRes = validateFeatureBranchName(task.branchName);
    let brKey = "";
    if (!brRes.ok) {
      violations.push({ code: brRes.code, taskId: task.taskId, field: "branchName", value: task.branchName, message: brRes.message });
    } else {
      brKey = brRes.compareKey;
      const dupBr = seenBranches.get(brKey);
      if (dupBr) {
        violations.push({ code: "BRANCH_DUPLICATE", taskId: task.taskId, conflictingTaskId: dupBr, field: "branchName", value: task.branchName, message: `Branch '${task.branchName}' duplicated with task '${dupBr}'` });
      } else {
        seenBranches.set(brKey, task.taskId);
      }
      const actBr = activeBranches.get(brKey);
      if (actBr) {
        violations.push({ code: "BRANCH_CONFLICT_ACTIVE", taskId: task.taskId, conflictingTaskId: actBr, field: "branchName", value: task.branchName, message: `Branch '${task.branchName}' conflicts with active task '${actBr}'` });
      }
      if (existingBranchKeys.has(brKey)) {
        violations.push({ code: "BRANCH_ALREADY_EXISTS", taskId: task.taskId, field: "branchName", value: task.branchName, message: `Branch '${task.branchName}' already exists` });
      }
    }

    if (task.ownedWritePaths.length === 0) {
      violations.push({ code: "OWNED_PATHS_EMPTY", taskId: task.taskId, field: "ownedWritePaths", value: "[]", message: `Task '${task.taskId}' must declare at least one owned write path` });
    }
    const taskEntries: PathEntry[] = [];
    for (const rawPath of task.ownedWritePaths) {
      const norm = normalizeOwnedWritePath(rawPath, platform);
      if (!norm.ok) {
        violations.push({ code: norm.code, taskId: task.taskId, field: "ownedWritePaths", value: rawPath, message: norm.message });
      } else {
        const entry: PathEntry = { taskId: task.taskId, isActive: false, canonical: norm.canonical, compareKey: norm.compareKey, segments: norm.compareKey.split("/") };
        taskEntries.push(entry);
        allPathEntries.push(entry);
      }
    }
    detectPathConflicts(taskEntries, true, violations);

    const port = portBase + i;
    const safeId = task.taskId.replace(/[^A-Za-z0-9._-]/g, "_");
    const baseTempDir = (platform === "win32" ? path.win32 : path.posix).join(tempRoot, `mausbot-wt-${safeId}`);
    plans.push({
      taskId: task.taskId,
      botId: task.botId,
      worktreePath: task.worktreePath,
      normalizedWorktreeKey: wtKey,
      branchName: task.branchName,
      normalizedBranchKey: brKey,
      baseRef: task.baseRef ?? "origin/main",
      normalizedOwnedPaths: taskEntries.map((e) => e.canonical),
      testIsolation: {
        port,
        baseTempDir,
        envHints: { MAUSBOT_WORKTREE_PORT: String(port), PYTEST_BASETEMP: baseTempDir, WORKTREE_TASK_ID: task.taskId },
      },
    });
  }

  detectPathConflicts(allPathEntries, false, violations);
  if (violations.length > 0) return { ok: false, normalizedRepoRoot, plans: [], violations };
  return { ok: true, normalizedRepoRoot, plans, violations: [] };
}
