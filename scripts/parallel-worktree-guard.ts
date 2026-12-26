#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";
import {
  parseParallelGuardManifest,
  validateParallelBatch,
  type GuardPlatform,
} from "../server/orchestration/parallel-worktree-guard.ts";
import {
  cleanupParallelWorktrees,
  provisionParallelWorktrees,
  type CleanupTarget,
} from "../server/orchestration/parallel-worktree-lifecycle.ts";

interface CliArgs {
  readonly command: "check" | "provision" | "cleanup";
  readonly manifestPath: string;
  readonly repoRoot?: string;
  readonly platform?: GuardPlatform;
  readonly force: boolean;
  readonly deleteBranch: boolean;
  readonly json: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const command = argv[0];
  if (command !== "check" && command !== "provision" && command !== "cleanup") {
    throw new Error("Usage: parallel-worktree-guard.ts <check|provision|cleanup> --manifest <path|-> [--repo-root <path>] [--platform win32|posix] [--force] [--delete-branch] [--json]");
  }
  let manifestPath = "";
  let repoRoot: string | undefined;
  let platform: GuardPlatform | undefined;
  let force = false;
  let deleteBranch = false;
  let json = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--manifest" && argv[i + 1]) manifestPath = argv[++i]!;
    else if (arg === "--repo-root" && argv[i + 1]) repoRoot = argv[++i]!;
    else if (arg === "--platform" && (argv[i + 1] === "win32" || argv[i + 1] === "posix")) platform = argv[++i] as GuardPlatform;
    else if (arg === "--force") force = true;
    else if (arg === "--delete-branch") deleteBranch = true;
    else if (arg === "--json") json = true;
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  if (!manifestPath) throw new Error("Missing required flag: --manifest <path|->");
  return { command, manifestPath, repoRoot, platform, force, deleteBranch, json };
}

function readManifestJson(manifestPath: string): unknown {
  const raw = manifestPath === "-" ? readFileSync(0, "utf8") : readFileSync(manifestPath, "utf8");
  return JSON.parse(raw);
}

function extractCleanupTargets(raw: unknown): { repoRoot?: string; targets: CleanupTarget[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Cleanup manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.targets) ? obj.targets : Array.isArray(obj.tasks) ? obj.tasks : null;
  if (!list) throw new Error("Cleanup manifest must contain 'targets' or 'tasks' array");
  const targets: CleanupTarget[] = list.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Invalid cleanup target at index ${idx}`);
    const t = item as Record<string, unknown>;
    const taskId = String(t.taskId ?? t.task_id ?? `task-${idx}`);
    const worktreePath = String(t.worktreePath ?? t.worktree_path ?? "");
    const branchRaw = t.branchName ?? t.branch_name;
    if (!worktreePath) throw new Error(`Missing worktreePath for cleanup target '${taskId}'`);
    return branchRaw ? { taskId, worktreePath, branchName: String(branchRaw) } : { taskId, worktreePath };
  });
  const repoRoot = typeof obj.repoRoot === "string" ? obj.repoRoot : typeof obj.repo_root === "string" ? obj.repo_root : undefined;
  return { repoRoot, targets };
}

function emit(payload: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }
}

export async function runParallelWorktreeGuardCli(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let rawJson: unknown;
  try {
    rawJson = readManifestJson(args.manifestPath);
  } catch (err) {
    process.stderr.write(`Failed to read manifest: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (args.command === "cleanup") {
    try {
      const extracted = extractCleanupTargets(rawJson);
      const repoRoot = args.repoRoot ?? extracted.repoRoot;
      if (!repoRoot) throw new Error("Missing --repo-root (or repoRoot in manifest) for cleanup");
      const res = await cleanupParallelWorktrees({
        repoRoot,
        targets: extracted.targets,
        force: args.force,
        deleteBranch: args.deleteBranch,
        platform: args.platform,
      });
      emit(res, args.json);
      return res.ok ? 0 : res.items.some((item) => item.status === "refused") ? 2 : 1;
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const parsed = parseParallelGuardManifest(rawJson);
  if (!parsed.ok) {
    emit({ ok: false, violations: parsed.violations }, args.json);
    return 2;
  }
  const batchInput = args.platform ? { ...parsed.data, platform: args.platform } : parsed.data;

  if (args.command === "check") {
    const result = validateParallelBatch(batchInput);
    emit(result, args.json);
    return result.ok ? 0 : 2;
  }

  const result = await provisionParallelWorktrees(batchInput);
  emit(result, args.json);
  if (result.ok) return 0;
  return result.violations.some((v) => v.code === "PROVISION_FAILED" || v.code === "GIT_INSPECTION_FAILED") ? 1 : 2;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("parallel-worktree-guard.ts")) {
  runParallelWorktreeGuardCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
