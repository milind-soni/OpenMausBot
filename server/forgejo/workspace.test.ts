import { spawn, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileInGroupAsync } from "../group-exec.ts";
import { projectCommonGitSubPath, projectSubPath, projectWorktree } from "../project-workspaces.ts";
import { createForgejoClient } from "./client.ts";
import { createForgejoWorkspaces, type ProjectWorkspace } from "./workspace.ts";

const userToken = "alice-synthetic-pat";
const bobToken = "bob-synthetic-pat";
const serviceToken = "forgejo-synthetic-service-token";
let scratch: string;
let server: Server;
let origin: string;
let denyPush = false;
let gitDelay = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}

function run(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}

async function smartHttp(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
  const auth = request.headers.authorization;
  const user = request.url?.startsWith("/alice/") ? "alice" : request.url?.startsWith("/bob/") ? "bob" : undefined;
  const token = user === "alice" ? userToken : user === "bob" ? bobToken : undefined;
  if (!user || auth !== `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`) {
    response.writeHead(401, { "WWW-Authenticate": "Basic realm=Forgejo" }).end();
    return;
  }
  if (denyPush && request.url?.includes("git-receive-pack")) {
    response.writeHead(403).end("synthetic permission denial");
    return;
  }
  if (gitDelay) await new Promise((resolve) => setTimeout(resolve, gitDelay));
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const url = new URL(request.url!, origin);
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: join(scratch, "remote"),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method!,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      REMOTE_USER: user,
      HTTP_GIT_PROTOCOL: Array.isArray(request.headers["git-protocol"]) ? request.headers["git-protocol"][0] : request.headers["git-protocol"] ?? "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(Buffer.concat(chunks));
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
  child.stderr.resume();
  child.once("close", () => {
    const bytes = Buffer.concat(output);
    const separator = bytes.indexOf("\r\n\r\n");
    const split = separator >= 0 ? separator : bytes.indexOf("\n\n");
    if (split < 0) {
      response.writeHead(500).end();
      return;
    }
    const headerText = bytes.subarray(0, split).toString();
    const body = bytes.subarray(split + (separator >= 0 ? 4 : 2));
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      const key = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === "status") status = Number(value.split(" ")[0]);
      else headers[key] = value;
    }
    response.writeHead(status, headers).end(body);
  });
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "forgejo-smart-http-"));
  for (const user of ["alice", "bob"]) {
    const bare = join(scratch, "remote", user, "project-workspace.git");
    const seed = join(scratch, `seed-${user}`);
    run("init", "--bare", "--initial-branch=main", bare);
    git(bare, "config", "http.receivepack", "true");
    run("init", "--initial-branch=main", seed);
    git(seed, "config", "user.name", "Fixture");
    git(seed, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(seed, "README.md"), `${user} project\n`);
    git(seed, "add", "README.md");
    git(seed, "commit", "-m", "Initial project");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "origin", "main");
  }

  server = createServer((request, response) => {
    if (request.url === "/api/v1/version") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ version: "1.22.0" }));
      return;
    }
    if (request.url === "/api/v1/user") {
      const login = request.headers.authorization === `token ${userToken}` ? "alice" : request.headers.authorization === `token ${bobToken}` ? "bob" : undefined;
      if (!login) response.writeHead(401).end();
      else response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ login }));
      return;
    }
    const repository = /^\/api\/v1\/repos\/(alice|bob)\/project-workspace$/.exec(request.url ?? "");
    if (repository) {
      const login = repository[1]!;
      if (request.headers.authorization !== `token ${serviceToken}`) response.writeHead(401).end();
      else response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        name: "project-workspace", default_branch: "main", clone_url: `${origin}/${login}/project-workspace.git`, owner: { login },
      }));
      return;
    }
    if (request.url?.startsWith("/alice/project-workspace.git/") || request.url?.startsWith("/bob/project-workspace.git/")) {
      void smartHttp(request, response);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

describe("per-user Forgejo workspaces over mocked smart HTTP", () => {
  it("isolates two users' two-task worktrees and preserves per-user remote history", async () => {
    const client = createForgejoClient({ origin, serviceToken });
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client });
    const first = await workspaces.bootstrap({ userId: "alice", taskId: "task-one", credential: userToken });
    const second = await workspaces.bootstrap({ userId: "alice", taskId: "task-two", credential: userToken });
    expect(second.commonRepository).toBe(first.commonRepository);
    expect(first.commonRepository).toBe(join(scratch, "workspaces", projectCommonGitSubPath("alice")));
    expect(first.worktree).toBe(join(scratch, "workspaces", projectSubPath("alice", "task-one", projectWorktree("task-one"))));
    expect(second.worktree).toBe(join(scratch, "workspaces", projectSubPath("alice", "task-two", projectWorktree("task-two"))));
    expect(second.worktree).not.toBe(first.worktree);
    expect(second.branch).not.toBe(first.branch);
    expect(readFileSync(join(first.worktree, "README.md"), "utf8")).toBe("alice project\n");

    const bobFirst = await workspaces.bootstrap({ userId: "bob", taskId: "task-one", credential: bobToken });
    const bobSecond = await workspaces.bootstrap({ userId: "bob", taskId: "task-two", credential: bobToken });
    expect(bobSecond.commonRepository).toBe(bobFirst.commonRepository);
    expect(bobFirst.commonRepository).not.toBe(first.commonRepository);
    expect(bobFirst.worktree).not.toBe(first.worktree);
    expect(readFileSync(join(bobFirst.worktree, "README.md"), "utf8")).toBe("bob project\n");
    expect(existsSync(join(bobFirst.worktree, "task.txt"))).toBe(false);

    writeFileSync(join(first.worktree, "task.txt"), "local edit\n");
    const commit = await workspaces.commit(first, userToken, "Complete task one", { name: "Alice", email: "alice@example.invalid" });
    await workspaces.push(first, userToken);
    expect(await workspaces.remoteBranch(first, userToken)).toEqual({ sha: commit, branch: first.branch });
    expect((await workspaces.history(first, userToken))[0]).toMatchObject({ sha: commit, authorName: "Alice", subject: "Complete task one" });
    writeFileSync(join(second.worktree, "task-two.txt"), "integrated lifecycle\n");
    const secondCommit = await workspaces.commitAndPush({ userId: "alice", taskId: "task-two", credential: userToken }, "Complete task two");
    expect(await workspaces.remoteBranch(second, userToken)).toEqual({ sha: secondCommit, branch: second.branch });
    expect(JSON.stringify(first)).not.toContain(userToken);
    expect(existsSync(join(scratch, "workspaces", "credentials"))).toBe(false);
    const files = readdirSync(join(scratch, "workspaces"), { recursive: true, withFileTypes: true });
    for (const file of files.filter(entry => entry.isFile())) {
      expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(userToken);
    }
  });

  it("resolves the API linked-worktree path after common Git is unmounted and recreated with dirty and unpushed state", async () => {
    const client = createForgejoClient({ origin, serviceToken });
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client });
    const workspace = await workspaces.open({ userId: "alice", taskId: "task-two", credential: userToken });
    writeFileSync(join(workspace.worktree, "unpushed.txt"), "local commit survives recreation\n");
    const unpushed = await workspaces.commit(workspace, userToken, "Unpushed controller recreation commit");
    writeFileSync(join(workspace.worktree, "dirty.txt"), "dirty state survives recreation\n");

    expect(readFileSync(join(workspace.worktree, ".git"), "utf8").trim()).toBe(`gitdir: ${workspace.commonRepository}/.git/worktrees/task-two`);
    const offline = `${workspace.commonRepository}.offline`;
    renameSync(workspace.commonRepository, offline);
    try {
      expect(() => git(workspace.worktree, "status", "--short")).toThrow(/not a git repository/);
    } finally {
      renameSync(offline, workspace.commonRepository);
    }

    expect(git(workspace.worktree, "rev-parse", "HEAD").trim()).toBe(unpushed);
    expect(git(workspace.worktree, "status", "--short")).toContain("dirty.txt");
    expect(readFileSync(join(workspace.worktree, "unpushed.txt"), "utf8")).toBe("local commit survives recreation\n");
    expect(readFileSync(join(workspace.worktree, "dirty.txt"), "utf8")).toBe("dirty state survives recreation\n");
  });

  it.runIf(process.platform !== "win32" && (process.getuid?.() === 0 || process.getuid?.() === 1000))("allows Git as EFS UID/GID 1000 with global config disabled", async () => {
    if (process.getuid?.() === 0) execFileSync("chown", ["-R", "1000:1000", scratch]);
    const client = createForgejoClient({ origin, serviceToken });
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client });
    const workspace = await workspaces.bootstrap({ userId: "alice", taskId: "efs-identity", credential: userToken });
    if (process.getuid?.() === 0) execFileSync("chown", ["-R", "1000:1000", scratch]);
    const result = await execFileInGroupAsync("git", ["-C", workspace.commonRepository, "status", "--short"], {
      uid: 1000,
      gid: 1000,
      env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("safe.directory");
  });

  it("preserves a local commit on non-fast-forward and permission failures and never force-pushes", async () => {
    const client = createForgejoClient({ origin, serviceToken });
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client });
    const workspace: ProjectWorkspace = {
      userId: "alice", taskId: "task-one", branch: "users/alice/tasks/task-one",
      commonRepository: join(scratch, "workspaces", "users", "alice", "common-git"),
      worktree: join(scratch, "workspaces", "users", "alice", "tasks", "task-one", "task-one"),
      repository: { owner: "alice", name: "project-workspace", defaultBranch: "main", cloneUrl: `${origin}/alice/project-workspace.git` },
    };
    const other = join(scratch, "other");
    await execFileInGroupAsync("git", ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`alice:${userToken}`).toString("base64")}`, "clone", `${origin}/alice/project-workspace.git`, other]);
    git(other, "checkout", "users/alice/tasks/task-one");
    git(other, "config", "user.name", "Other");
    git(other, "config", "user.email", "other@example.invalid");
    writeFileSync(join(other, "remote.txt"), "remote advance\n");
    git(other, "add", "remote.txt");
    git(other, "commit", "-m", "Remote advance");
    await execFileInGroupAsync("git", ["-C", other, "-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`alice:${userToken}`).toString("base64")}`, "push", "origin", "HEAD:users/alice/tasks/task-one"]);
    const remoteSha = git(other, "rev-parse", "HEAD").trim();

    writeFileSync(join(workspace.worktree, "local.txt"), "must survive\n");
    const localSha = await workspaces.commit(workspace, userToken, "Local unpushed work");
    await expect(workspaces.push(workspace, userToken)).rejects.toMatchObject({ code: "non-fast-forward" });
    expect(git(workspace.worktree, "rev-parse", "HEAD").trim()).toBe(localSha);
    expect(readFileSync(join(workspace.worktree, "local.txt"), "utf8")).toBe("must survive\n");
    expect((await workspaces.remoteBranch(workspace, userToken))?.sha).toBe(remoteSha);

    denyPush = true;
    try { await expect(workspaces.push(workspace, userToken)).rejects.toMatchObject({ code: "permission-denied" }); } finally { denyPush = false; }
    expect(git(workspace.worktree, "rev-parse", "HEAD").trim()).toBe(localSha);
    expect((await workspaces.remoteBranch(workspace, userToken))?.sha).toBe(remoteSha);

    git(workspace.commonRepository, "remote", "set-url", "origin", "https://evil.invalid/alice/project-workspace.git");
    await expect(workspaces.push(workspace, userToken)).rejects.toMatchObject({ code: "unauthorized-client" });
    expect(git(workspace.worktree, "rev-parse", "HEAD").trim()).toBe(localSha);
    git(workspace.commonRepository, "remote", "set-url", "origin", workspace.repository.cloneUrl);
  });

  it("reports missing and revoked per-user credentials without creating a task worktree", async () => {
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client: createForgejoClient({ origin, serviceToken }) });
    await expect(workspaces.bootstrap({ userId: "alice", taskId: "missing", credential: "" })).rejects.toMatchObject({ code: "missing-credentials" });
    await expect(workspaces.bootstrap({ userId: "alice", taskId: "revoked", credential: "revoked-synthetic-pat" })).rejects.toMatchObject({ code: "credentials-revoked" });
    await expect(workspaces.bootstrap({ userId: "alice", taskId: "service-fallback", credential: serviceToken })).rejects.toMatchObject({ code: "credentials-revoked" });

    const workspace: ProjectWorkspace = {
      userId: "alice", taskId: "task-one", branch: "users/alice/tasks/task-one",
      commonRepository: join(scratch, "workspaces", "users", "alice", "common-git"),
      worktree: join(scratch, "workspaces", "users", "alice", "tasks", "task-one", "task-one"),
      repository: { owner: "alice", name: "project-workspace", defaultBranch: "main", cloneUrl: `${origin}/alice/project-workspace.git` },
    };
    await expect(workspaces.remoteBranch(workspace, "revoked-synthetic-pat")).rejects.toMatchObject({ code: "credentials-revoked" });
    await expect(workspaces.remoteBranch(workspace, "")).rejects.toMatchObject({ code: "missing-credentials" });
    expect(existsSync(join(scratch, "workspaces", "credentials"))).toBe(false);
  });

  it("times out a Git operation without damaging the worktree", async () => {
    const workspaces = createForgejoWorkspaces({ root: join(scratch, "workspaces"), client: createForgejoClient({ origin, serviceToken }), timeoutMs: 40 });
    const workspace: ProjectWorkspace = {
      userId: "alice", taskId: "task-one", branch: "users/alice/tasks/task-one",
      commonRepository: join(scratch, "workspaces", "users", "alice", "common-git"),
      worktree: join(scratch, "workspaces", "users", "alice", "tasks", "task-one", "task-one"),
      repository: { owner: "alice", name: "project-workspace", defaultBranch: "main", cloneUrl: `${origin}/alice/project-workspace.git` },
    };
    gitDelay = 250;
    try { await expect(workspaces.remoteBranch(workspace, userToken)).rejects.toMatchObject({ code: "timeout" }); } finally { gitDelay = 0; }
    expect(readFileSync(join(workspace.worktree, "local.txt"), "utf8")).toBe("must survive\n");
  });
});
