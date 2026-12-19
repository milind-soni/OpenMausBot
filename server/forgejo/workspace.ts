import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileInGroupAsync } from "../group-exec.ts";
import { ForgejoError, type ForgejoClient, type ForgejoRepository } from "./client.ts";
import { WorkspaceOperationQueue } from "./operations.ts";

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
  operations?: WorkspaceOperationQueue;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function validIdentity(identity: Pick<WorkspaceIdentity, "userId" | "taskId">): void {
  if (!identifier.test(identity.userId) || !identifier.test(identity.taskId)) {
    throw new ForgejoError("unauthorized-client", "User and task identifiers must be bounded alphanumeric identifiers.");
  }
}

function validCredential(credential: string): void {
  if (!credential) throw new ForgejoError("missing-credentials", "A per-user Forgejo credential is required.");
}

function scrubEnvironment(): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|SSH_ASKPASS$|PAGER$|LESS$|EDITOR$|VISUAL$|XDG_CONFIG_HOME$|OMB_FORGEJO_)/i.test(key)));
  return {
    ...kept,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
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

export function createForgejoWorkspaces(options: ForgejoWorkspaceOptions) {
  const root = options.root;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const operations = options.operations ?? new WorkspaceOperationQueue();

  async function git(cwd: string | undefined, args: string[], identity?: Pick<WorkspaceIdentity, "userId" | "credential">): Promise<string> {
    const settings = [
      "core.hooksPath=/dev/null",
      "core.fsmonitor=false",
      "protocol.ext.allow=never",
      "protocol.file.allow=never",
      "credential.interactive=never",
      "credential.helper=",
    ];
    const temporary = identity ? mkdtempSync(join(tmpdir(), "omb-forgejo-askpass-")) : undefined;
    try {
      const env = scrubEnvironment();
      if (identity && temporary) {
        validCredential(identity.credential);
        const askpass = join(temporary, "askpass.sh");
        writeFileSync(askpass, "#!/bin/sh\ncase \"$1\" in\n  *Username*) printf '%s\\n' \"$OMB_FORGEJO_USERNAME\" ;;\n  *Password*) printf '%s\\n' \"$OMB_FORGEJO_PASSWORD\" ;;\nesac\n", { mode: 0o700 });
        env.GIT_ASKPASS = askpass;
        env.SSH_ASKPASS = "/bin/false";
        env.OMB_FORGEJO_USERNAME = identity.userId;
        env.OMB_FORGEJO_PASSWORD = identity.credential;
      }
      const result = await execFileInGroupAsync("git", [
        ...settings.flatMap((setting) => ["-c", setting]),
        ...(cwd ? ["-C", cwd] : []),
        ...args,
      ], { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
      return result.stdout;
    } catch (error) {
      throw gitFailure(error, Boolean(identity));
    } finally {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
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

  async function checkOrigin(workspace: ProjectWorkspace, identity: Pick<WorkspaceIdentity, "userId" | "credential">): Promise<void> {
    checkWorkspace(workspace);
    const expected = `${options.client.origin}/${workspace.userId}/project-workspace.git`;
    const actual = (await git(workspace.commonRepository, ["remote", "get-url", "origin"], identity)).trim();
    if (actual !== expected) throw new ForgejoError("unauthorized-client", "The repository origin is outside the Forgejo allowlist; it was left unchanged.");
  }

  async function open(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
    validIdentity(identity);
    validCredential(identity.credential);
    await options.client.checkVersion();
    await options.client.verifyUser(identity.userId, identity.credential);
    const repository = await options.client.ensureRepository(identity.userId, "project-workspace");
    const location = paths(identity);
    if (!existsSync(location.common) || !existsSync(location.worktree)) {
      throw new ForgejoError("not-found", "The task worktree is missing; local state was left unchanged.");
    }
    const workspace = { userId: identity.userId, taskId: identity.taskId, branch: location.branch, commonRepository: location.common, worktree: location.worktree, repository };
    await checkOrigin(workspace, identity);
    const branch = (await git(location.worktree, ["branch", "--show-current"], identity)).trim();
    if (branch !== location.branch) throw new ForgejoError("unauthorized-client", "The task worktree is on a conflicting branch; it was left unchanged.");
    return workspace;
  }

  async function bootstrap(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
    validIdentity(identity);
    validCredential(identity.credential);
    await options.client.checkVersion();
    await options.client.verifyUser(identity.userId, identity.credential);
    const repository = await options.client.ensureRepository(identity.userId, "project-workspace");
    const location = paths(identity);
    if (existsSync(location.worktree)) return open(identity);
    mkdirSync(join(location.userRoot, "tasks"), { recursive: true, mode: 0o700 });
    if (!existsSync(location.common)) {
      await git(undefined, ["clone", "--", repository.cloneUrl, location.common], identity);
    }
    const workspace = { userId: identity.userId, taskId: identity.taskId, branch: location.branch, commonRepository: location.common, worktree: location.worktree, repository };
    await checkOrigin(workspace, identity);
    await git(location.common, ["fetch", "--prune", "origin"], identity);
    const branchExists = await git(location.common, ["ls-remote", "--heads", "origin", `refs/heads/${location.branch}`], identity);
    if (branchExists.trim()) throw new ForgejoError("request-failed", "The task branch already exists; choose a new task identifier.");
    await git(location.common, ["worktree", "add", "-b", location.branch, location.worktree, `origin/${repository.defaultBranch}`], identity);
    return workspace;
  }

  async function commit(workspace: ProjectWorkspace, identity: Pick<WorkspaceIdentity, "userId" | "credential">, message: string, author?: { name: string; email: string }): Promise<string> {
    if (!message.trim() || /[\0\r\n]/.test(message)) throw new ForgejoError("request-failed", "A single-line commit message is required.");
    checkWorkspace(workspace);
    await git(workspace.worktree, ["add", "--all"], identity);
    await git(workspace.worktree, [
      "-c", `user.name=${author?.name ?? workspace.userId}`,
      "-c", `user.email=${author?.email ?? `${workspace.userId}@users.invalid`}`,
      "-c", "commit.gpgsign=false",
      "commit", "-m", message,
    ], identity);
    return (await git(workspace.worktree, ["rev-parse", "HEAD"], identity)).trim();
  }

  async function push(workspace: ProjectWorkspace, identity: Pick<WorkspaceIdentity, "userId" | "credential">): Promise<void> {
    await checkOrigin(workspace, identity);
    await git(workspace.worktree, ["push", "origin", `HEAD:refs/heads/${workspace.branch}`], identity);
  }

  function serialized<T>(identity: Pick<WorkspaceIdentity, "userId" | "taskId">, operation: () => Promise<T>): Promise<T> {
    validIdentity(identity);
    return operations.run(join(root, "users", identity.userId), operation);
  }

  return {
    bootstrap(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
      return serialized(identity, () => bootstrap(identity));
    },

    open(identity: WorkspaceIdentity): Promise<ProjectWorkspace> {
      return serialized(identity, () => open(identity));
    },

    commit(workspace: ProjectWorkspace, credential: string, message: string, author?: { name: string; email: string }): Promise<string> {
      return serialized(workspace, async () => {
        const opened = await open({ ...workspace, credential });
        return commit(opened, { userId: workspace.userId, credential }, message, author);
      });
    },

    push(workspace: ProjectWorkspace, credential: string): Promise<void> {
      return serialized(workspace, async () => {
        const opened = await open({ ...workspace, credential });
        return push(opened, { userId: workspace.userId, credential });
      });
    },

    commitAndPush(identity: WorkspaceIdentity, message: string, author?: { name: string; email: string }): Promise<string> {
      return serialized(identity, async () => {
        const workspace = await open(identity);
        const sha = await commit(workspace, identity, message, author);
        await push(workspace, identity);
        return sha;
      });
    },

    remoteBranch(workspace: ProjectWorkspace, credential: string): Promise<{ sha: string; branch: string } | null> {
      return serialized(workspace, async () => {
        const opened = await open({ ...workspace, credential });
        const output = await git(opened.commonRepository, ["ls-remote", "--heads", "origin", `refs/heads/${opened.branch}`], { userId: workspace.userId, credential });
        const match = /^([0-9a-f]{40,64})\s+refs\/heads\/(\S+)$/m.exec(output);
        return match ? { sha: match[1]!, branch: match[2]! } : null;
      });
    },

    history(workspace: ProjectWorkspace, credential: string, limit = 50): Promise<RemoteCommit[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ForgejoError("request-failed", "History limit must be between 1 and 200.");
      return serialized(workspace, async () => {
        const opened = await open({ ...workspace, credential });
        const identity = { userId: workspace.userId, credential };
        await git(opened.commonRepository, ["fetch", "origin", opened.branch], identity);
        const output = await git(opened.commonRepository, ["log", `-${limit}`, "--format=%H%x09%an%x09%ae%x09%aI%x09%s", `origin/${opened.branch}`], identity);
        return output.trim().split("\n").filter(Boolean).map((line) => {
          const [sha, authorName, authorEmail, authoredAt, ...subject] = line.split("\t");
          if (!sha || !authorName || !authorEmail || !authoredAt) throw new ForgejoError("malformed-response", "Git returned malformed history.");
          return { sha, authorName, authorEmail, authoredAt, subject: subject.join("\t") };
        });
      });
    },
  };
}

export type ForgejoWorkspaces = ReturnType<typeof createForgejoWorkspaces>;
