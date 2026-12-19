import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileInGroupAsync } from "../group-exec.ts";
import { shellQuote } from "../github/git-env.ts";
import { ForgejoError, type ForgejoClient, type ForgejoRepository } from "./client.ts";

export type WorkspaceIdentity = {
  userId: string;
  taskId: string;
  credential: string;
};

export type ProjectWorkspace = {
  userId: string;
  taskId: string;
  branch: string;
  commonRepository: string;
  worktree: string;
  repository: ForgejoRepository;
};

export type RemoteCommit = {
  sha: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  subject: string;
};

export type ForgejoWorkspaceOptions = {
  root: string;
  client: ForgejoClient;
  timeoutMs?: number;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function validIdentity(identity: Pick<WorkspaceIdentity, "userId" | "taskId">): void {
  if (!identifier.test(identity.userId) || !identifier.test(identity.taskId)) {
    throw new ForgejoError("unauthorized-client", "User and task identifiers must be bounded alphanumeric identifiers.");
  }
}

function scrubEnvironment(): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|SSH_ASKPASS$|PAGER$|LESS$|EDITOR$|VISUAL$|XDG_CONFIG_HOME$)/i.test(key)));
  return {
    ...kept,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
    GIT_PAGER: "cat",
    GIT_TRACE: "0",
    GIT_TRACE_PACKET: "0",
    GIT_TRACE_CURL: "0",
    LC_ALL: "C",
  };
}

function gitFailure(error: unknown, hasCredential: boolean): ForgejoError {
  if (error instanceof ForgejoError) return error;
  const detail = error instanceof Error ? error : new Error(String(error));
  const safe = "stderr" in detail && typeof detail.stderr === "string" ? detail.stderr : detail.message;
  const killed = "killed" in detail && detail.killed === true;
  if (killed || /timed out|timeout/i.test(safe)) return new ForgejoError("timeout", "Git operation timed out.");
  if (/non-fast-forward|fetch first|rejected.*\[rejected\]/i.test(safe)) return new ForgejoError("non-fast-forward", "The remote branch advanced; local work was left unchanged.");
  if (/401|authentication failed|invalid username or token|revoked/i.test(safe)) {
    return new ForgejoError(hasCredential ? "credentials-revoked" : "missing-credentials", "Forgejo rejected the per-user Git credential.");
  }
  if (/403|permission denied|not authorized|write access/i.test(safe)) return new ForgejoError("permission-denied", "Forgejo denied the Git operation; local work was left unchanged.");
  if (/502|503|504|service unavailable|could not connect|connection refused/i.test(safe)) return new ForgejoError("service-unavailable", "Forgejo Git service is unavailable.");
  return new ForgejoError("request-failed", `Git operation failed: ${safe.trim().split("\n").at(-1)?.slice(0, 300) || "unknown error"}`);
}

/** Per-user store: the helper path is durable, the PAT is only in its mode-0600 credential file. */
function installCredentialHelper(root: string, userId: string, credential: string): string {
  if (!credential) throw new ForgejoError("missing-credentials", "A per-user Forgejo credential is required.");
  const directory = join(root, "credentials", userId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const file = join(directory, "credential");
  writeFileSync(file, `${userId}\n${credential}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  const helper = join(directory, "helper.sh");
  const script = `#!/bin/sh\ncase "\${1-}" in\n  get)\n    {\n      IFS= read -r username\n      IFS= read -r password\n      printf 'username=%s\\npassword=%s\\n' "$username" "$password"\n    } < ${shellQuote(file)}\n    ;;\nesac\n`;
  writeFileSync(helper, script, { mode: 0o700 });
  chmodSync(helper, 0o700);
  return helper;
}

export function createForgejoWorkspaces(options: ForgejoWorkspaceOptions) {
  const root = options.root;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const queues = new Map<string, Promise<unknown>>();

  function helperFor(userId: string): string {
    const helper = join(root, "credentials", userId, "helper.sh");
    if (!existsSync(join(root, "credentials", userId, "credential"))) throw new ForgejoError("missing-credentials", "A per-user Forgejo credential is required.");
    return helper;
  }

  async function git(cwd: string | undefined, args: string[], helper?: string): Promise<string> {
    const settings = [
      "core.hooksPath=/dev/null",
      "core.fsmonitor=false",
      "protocol.ext.allow=never",
      "protocol.file.allow=never",
      "credential.interactive=never",
      "credential.helper=",
      ...(helper ? [`credential.helper=!${shellQuote(helper)}`] : []),
    ];
    try {
      const result = await execFileInGroupAsync("git", [
        ...settings.flatMap((setting) => ["-c", setting]),
        ...(cwd ? ["-C", cwd] : []),
        ...args,
      ], { env: scrubEnvironment(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
      return result.stdout;
    } catch (error) {
      throw gitFailure(error, Boolean(helper));
    }
  }

  function paths(identity: Pick<WorkspaceIdentity, "userId" | "taskId">) {
    const userRoot = join(root, "users", identity.userId);
    return {
      userRoot,
      common: join(userRoot, "common-git"),
      worktree: join(userRoot, "tasks", identity.taskId, identity.taskId),
      branch: `users/${identity.userId}/tasks/${identity.taskId}`,
    };
  }

  function checkWorkspace(workspace: ProjectWorkspace): void {
    validIdentity(workspace);
    const expected = paths(workspace);
    if (workspace.commonRepository !== expected.common || workspace.worktree !== expected.worktree || workspace.branch !== expected.branch) {
      throw new ForgejoError("unauthorized-client", "Workspace paths or branch do not match the per-user layout.");
    }
  }

  async function checkOrigin(workspace: ProjectWorkspace, helper: string): Promise<void> {
    checkWorkspace(workspace);
    const expected = `${options.client.origin}/${workspace.userId}/project-workspace.git`;
    const actual = (await git(workspace.commonRepository, ["remote", "get-url", "origin"], helper)).trim();
    if (actual !== expected) throw new ForgejoError("unauthorized-client", "The repository origin is outside the Forgejo allowlist; it was left unchanged.");
  }

  async function bootstrap(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
    validIdentity(identity);
    await options.client.checkVersion();
    await options.client.verifyUser(identity.userId, identity.credential);
    const repository = await options.client.ensureRepository(identity.userId, "project-workspace");
    const location = paths(identity);
    const helper = installCredentialHelper(root, identity.userId, identity.credential);
    mkdirSync(join(location.userRoot, "tasks"), { recursive: true, mode: 0o700 });
    if (existsSync(location.worktree)) throw new ForgejoError("request-failed", "The task worktree already exists; it was left unchanged.");
    if (!existsSync(location.common)) {
      await git(undefined, ["clone", "--", repository.cloneUrl, location.common], helper);
    }
    const actualOrigin = (await git(location.common, ["remote", "get-url", "origin"], helper)).trim();
    if (actualOrigin !== repository.cloneUrl) throw new ForgejoError("unauthorized-client", "The common repository has a conflicting origin; it was left unchanged.");
    await git(location.common, ["fetch", "--prune", "origin"], helper);
    const branchExists = await git(location.common, ["ls-remote", "--heads", "origin", `refs/heads/${location.branch}`], helper);
    if (branchExists.trim()) throw new ForgejoError("request-failed", "The task branch already exists; choose a new task identifier.");
    await git(location.common, ["worktree", "add", "-b", location.branch, location.worktree, `origin/${repository.defaultBranch}`], helper);
    return { userId: identity.userId, taskId: identity.taskId, branch: location.branch, commonRepository: location.common, worktree: location.worktree, repository };
  }

  return {
    bootstrap(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
      validIdentity(identity);
      const key = join(root, "users", identity.userId);
      const previous = queues.get(key) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => bootstrap(identity));
      queues.set(key, next);
      return next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
    },

    async commit(workspace: ProjectWorkspace, message: string, author?: { name: string; email: string }): Promise<string> {
      if (!message.trim() || /[\0\r\n]/.test(message)) throw new ForgejoError("request-failed", "A single-line commit message is required.");
      checkWorkspace(workspace);
      const helper = helperFor(workspace.userId);
      await git(workspace.worktree, ["add", "--all"], helper);
      await git(workspace.worktree, [
        "-c", `user.name=${author?.name ?? workspace.userId}`,
        "-c", `user.email=${author?.email ?? `${workspace.userId}@users.invalid`}`,
        "-c", "commit.gpgsign=false",
        "commit", "-m", message,
      ], helper);
      return (await git(workspace.worktree, ["rev-parse", "HEAD"], helper)).trim();
    },

    async push(workspace: ProjectWorkspace): Promise<void> {
      const helper = helperFor(workspace.userId);
      await checkOrigin(workspace, helper);
      await git(workspace.worktree, ["push", "origin", `HEAD:refs/heads/${workspace.branch}`], helper);
    },

    async remoteBranch(workspace: ProjectWorkspace): Promise<{ sha: string; branch: string } | null> {
      const helper = helperFor(workspace.userId);
      await checkOrigin(workspace, helper);
      const output = await git(workspace.commonRepository, ["ls-remote", "--heads", "origin", `refs/heads/${workspace.branch}`], helper);
      const match = /^([0-9a-f]{40,64})\s+refs\/heads\/(\S+)$/m.exec(output);
      return match ? { sha: match[1]!, branch: match[2]! } : null;
    },

    async history(workspace: ProjectWorkspace, limit = 50): Promise<RemoteCommit[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ForgejoError("request-failed", "History limit must be between 1 and 200.");
      const helper = helperFor(workspace.userId);
      await checkOrigin(workspace, helper);
      await git(workspace.commonRepository, ["fetch", "origin", workspace.branch], helper);
      const output = await git(workspace.commonRepository, ["log", `-${limit}`, "--format=%H%x09%an%x09%ae%x09%aI%x09%s", `origin/${workspace.branch}`], helper);
      return output.trim().split("\n").filter(Boolean).map((line) => {
        const [sha, authorName, authorEmail, authoredAt, ...subject] = line.split("\t");
        if (!sha || !authorName || !authorEmail || !authoredAt) throw new ForgejoError("malformed-response", "Git returned malformed history.");
        return { sha, authorName, authorEmail, authoredAt, subject: subject.join("\t") };
      });
    },
  };
}

export type ForgejoWorkspaces = ReturnType<typeof createForgejoWorkspaces>;
