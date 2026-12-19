import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateComputerSpec } from "../packages/computer-controller/src/validation.ts";
import { createGateway } from "../packages/computer-gateway/src/server.ts";
import type { CleanupResult } from "./forgejo/preservation.ts";
import {
  PROJECT_IDLE_TIMEOUT_MINUTES,
  ProjectWorkspaceService,
  expectedProjectComputerSpec,
  projectCommonGitSubPath,
  projectComputerName,
  projectSubPath,
  projectWorktree,
  type ProjectCaller,
  type ProjectComputer,
  type ProjectResource,
  type ProjectWorkspaceStore,
} from "./project-workspaces.ts";

const GROUP = "11111111-1111-4111-8111-111111111111";
const USER = "p_aaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "p_bbbbbbbbbbbbbbbbbbbbbb";
const caller: ProjectCaller = { person: USER, authMethod: "entra-oidc", entraGroups: [GROUP] };
const PROJECT: ProjectResource = { metadata: { name: "alpha" }, spec: { entraGroupId: GROUP, storage: { size: "50Gi", storageClassName: "efs" }, persistence: { reclaimPolicy: "Retain" } } };

class FakeStore implements ProjectWorkspaceStore {
  computers: ProjectComputer[] = [];
  readonly project: ProjectResource | null;
  constructor(project: ProjectResource | null = PROJECT) { this.project = project; }
  async getProject(name: string) { return this.project?.metadata?.name === name ? this.project : null; }
  async listComputers() { return this.computers.map(computer => structuredClone(computer)); }
  async createComputer(computer: ProjectComputer) {
    await new Promise(resolve => setTimeout(resolve, 2));
    this.computers.push(structuredClone(computer));
  }
  async recordActivity(name: string, activityAt: string) {
    const computer = this.computers.find(candidate => candidate.metadata?.name === name);
    if (computer) computer.metadata!.annotations = { ...computer.metadata!.annotations, "mausbot.io/authenticated-activity-at": activityAt };
  }
  async setDesiredState(name: string, desiredState: "Running" | "Stopped") {
    const computer = this.computers.find(candidate => candidate.metadata?.name === name);
    if (computer) computer.spec!.desiredState = desiredState;
  }
  async deleteComputer(name: string) {
    this.computers = this.computers.filter(computer => computer.metadata?.name !== name);
  }
}

function service(store: FakeStore, now = Date.parse("2026-01-01T01:00:00Z")) {
  return new ProjectWorkspaceService({ store, classRef: "project-fixed", now: () => now });
}

describe("Project workspace API policy", () => {
  it("requires the Project's Entra group and an Entra session", async () => {
    const store = new FakeStore();
    await expect(service(store).create({ ...caller, entraGroups: [] }, "alpha", { task: "one" })).rejects.toMatchObject({ status: 403 });
    await expect(service(store).create({ ...caller, authMethod: "owner-recovery" }, "alpha", { task: "one" })).rejects.toMatchObject({ status: 403 });
    await expect(service(store).create(caller, "wrong", { task: "one" })).rejects.toMatchObject({ status: 404 });
    expect(store.computers).toHaveLength(0);
  });

  it("derives fixed class, owner, names, Project paths and idle policy and is idempotent", async () => {
    const store = new FakeStore();
    const gatewayTokenHash = vi.fn(async () => "a".repeat(64));
    const api = new ProjectWorkspaceService({ store, classRef: "project-fixed", gatewayTokenHash });
    const first = await api.create(caller, "alpha", { task: "fix-login" });
    const retry = await api.create(caller, "alpha", { task: "fix-login" });
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(store.computers).toHaveLength(1);
    expect(first.computer).toMatchObject({
      metadata: { name: projectComputerName("alpha", "fix-login") },
      spec: {
        classRef: "project-fixed", projectRef: "alpha", user: USER, task: "fix-login",
        owner: { kind: "user", id: USER }, desiredState: "Running", idleTimeoutMinutes: 60,
        worktree: projectWorktree("fix-login"),
        subPath: projectSubPath(USER, "fix-login", "fix-login"),
        commonGitSubPath: projectCommonGitSubPath(USER),
      },
    });
    expect(first.computer.spec?.gatewayTokenHash).toBe("a".repeat(64));
    expect(gatewayTokenHash).toHaveBeenCalledOnce();
    expect(gatewayTokenHash).toHaveBeenCalledWith(projectComputerName("alpha", "fix-login"));
  });

  it("keeps two users' two-task paths isolated and valid for the controller", async () => {
    const store = new FakeStore();
    const api = service(store);
    for (const [person, firstTask, secondTask] of [[USER, "one", "two"], [OTHER, "three", "four"]] as const) {
      await api.create({ ...caller, person }, "alpha", { task: firstTask });
      await store.setDesiredState(projectComputerName("alpha", firstTask), "Stopped");
      await api.create({ ...caller, person }, "alpha", { task: secondTask });
      await store.setDesiredState(projectComputerName("alpha", secondTask), "Stopped");
    }
    expect(store.computers).toHaveLength(4);
    expect(new Set(store.computers.map(computer => computer.spec?.subPath)).size).toBe(4);
    expect(new Set(store.computers.map(computer => computer.spec?.commonGitSubPath)).size).toBe(2);
    for (const computer of store.computers) {
      expect(validateComputerSpec(computer.spec as ReturnType<typeof expectedProjectComputerSpec>)).toEqual([]);
      expect(computer.spec?.persistence).toBeUndefined();
    }
  });

  it("rejects a duplicate writer for the same Project task", async () => {
    const store = new FakeStore();
    await service(store).create(caller, "alpha", { task: "shared-task" });
    await expect(service(store).create({ ...caller, person: OTHER }, "alpha", { task: "shared-task" })).rejects.toMatchObject({ status: 409 });
    expect(store.computers).toHaveLength(1);
  });

  it("serializes concurrent creation so only one Computer can run", async () => {
    const store = new FakeStore();
    const api = service(store);
    const results = await Promise.allSettled([
      api.create(caller, "alpha", { task: "one" }),
      api.create(caller, "alpha", { task: "two" }),
      api.create(caller, "alpha", { task: "three" }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(2);
    expect(store.computers).toHaveLength(1);
  });

  it("enforces three total across concurrent creation after earlier Computers stop", async () => {
    const store = new FakeStore();
    const api = service(store);
    await api.create(caller, "alpha", { task: "one" });
    await store.setDesiredState(projectComputerName("alpha", "one"), "Stopped");
    await api.create(caller, "alpha", { task: "two" });
    await store.setDesiredState(projectComputerName("alpha", "two"), "Stopped");
    const results = await Promise.allSettled([
      api.create(caller, "alpha", { task: "three" }),
      api.create(caller, "alpha", { task: "four" }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(store.computers).toHaveLength(3);
  });

  it("bootstraps Forgejo before creating a Computer with the operation credential", async () => {
    const store = new FakeStore();
    const bootstrap = vi.fn(async () => undefined);
    const api = new ProjectWorkspaceService({
      store, classRef: "project-fixed",
      forgejo: { bootstrap, commitAndPush: vi.fn(), cleanup: vi.fn() },
    });
    await api.create(caller, "alpha", { task: "git" }, "alice-operation-pat");
    expect(bootstrap).toHaveBeenCalledWith({ userId: USER, taskId: "git", credential: "alice-operation-pat" });
    expect(store.computers).toHaveLength(1);
    expect(JSON.stringify(store.computers)).not.toContain("alice-operation-pat");
  });

  it("commits and non-force-pushes only the caller's running Project worktree", async () => {
    const store = new FakeStore();
    const commitAndPush = vi.fn(async () => "a".repeat(40));
    const api = new ProjectWorkspaceService({
      store, classRef: "project-fixed",
      forgejo: { bootstrap: vi.fn(), commitAndPush, cleanup: vi.fn() },
    });
    await api.create(caller, "alpha", { task: "git" }, "first-pat");
    await expect(api.commitAndPush(caller, "alpha", "git", { message: "Complete" }, "rotated-pat")).resolves.toEqual({ sha: "a".repeat(40) });
    expect(commitAndPush).toHaveBeenCalledWith({ userId: USER, taskId: "git", credential: "rotated-pat" }, "Complete", undefined);
    await expect(api.commitAndPush({ ...caller, person: OTHER }, "alpha", "git", { message: "Steal" }, "other-pat")).rejects.toMatchObject({ status: 404 });
    expect(commitAndPush).toHaveBeenCalledOnce();
  });

  it("cleans up only after all writers stop and retains records for quarantine", async () => {
    const store = new FakeStore();
    const cleanup = vi.fn<() => Promise<CleanupResult>>(async () => ({ state: "quarantined", reason: "unknown repository" }));
    const api = new ProjectWorkspaceService({
      store, classRef: "project-fixed",
      forgejo: { bootstrap: vi.fn(), commitAndPush: vi.fn(), cleanup },
    });
    await api.create(caller, "alpha", { task: "git" }, "pat");
    await expect(api.cleanup(caller, "alpha")).rejects.toMatchObject({ status: 409 });
    await store.setDesiredState(projectComputerName("alpha", "git"), "Stopped");
    await expect(api.cleanup(caller, "alpha")).rejects.toMatchObject({ status: 409 });
    store.computers[0]!.status = { phase: "Stopped" };
    await expect(api.cleanup(caller, "alpha")).resolves.toMatchObject({ deletedComputers: 0 });
    expect(store.computers).toHaveLength(1);
    cleanup.mockResolvedValue({ state: "deleted-disposable" });
    await expect(api.cleanup(caller, "alpha")).resolves.toMatchObject({ deletedComputers: 1 });
    expect(store.computers).toHaveLength(0);
  });

  it("resumes a stopped Computer, reports real gateway use, then commits and pushes without replacing identity or storage", async () => {
    const store = new FakeStore();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const bootstrap = vi.fn(async () => undefined);
    const commitAndPush = vi.fn(async () => "b".repeat(40));
    const api = new ProjectWorkspaceService({
      store, classRef: "project-fixed", now: () => now,
      forgejo: { bootstrap, commitAndPush, cleanup: vi.fn() },
    });
    await api.create(caller, "alpha", { task: "resume" }, "first-pat");
    const name = projectComputerName("alpha", "resume");
    const original = structuredClone(store.computers[0]!.spec!);
    await store.setDesiredState(name, "Stopped");
    store.computers[0]!.status = { phase: "Stopped" };

    now = Date.parse("2026-01-01T00:30:00Z");
    const resumed = await api.create(caller, "alpha", { task: "resume" });
    expect(resumed.status).toBe(200);
    expect(resumed.computer.spec?.desiredState).toBe("Running");
    expect(store.computers).toHaveLength(1);
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(store.computers[0]!.spec).toEqual({ ...original, desiredState: "Running" });
    expect(store.computers[0]!.spec?.gatewayTokenHash).toBe(original.gatewayTokenHash);

    const token = "project-resume-gateway-token-32-bytes";
    const workspace = mkdtempSync(join(tmpdir(), "project-resume-gateway-"));
    const gateway = createGateway({
      tokenSha256: createHash("sha256").update(token).digest("hex"), port: 0, workspace,
      cuaExecutable: "unused", cuaSocket: "unused",
      onActivity: () => {
        now = Date.parse("2026-01-01T00:45:00Z");
        void store.recordActivity(name, new Date(now).toISOString());
      },
    });
    await new Promise<void>(resolve => gateway.server.listen(0, "127.0.0.1", resolve));
    try {
      const address = gateway.server.address();
      if (!address || typeof address !== "object") throw new Error("Gateway did not bind.");
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/capabilities`, { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      await expect.poll(() => store.computers[0]?.metadata?.annotations?.["mausbot.io/authenticated-activity-at"])
        .toBe("2026-01-01T00:45:00.000Z");
      await expect(api.commitAndPush(caller, "alpha", "resume", { message: "After resume" }, "rotated-pat"))
        .resolves.toEqual({ sha: "b".repeat(40) });
      expect(commitAndPush).toHaveBeenCalledWith({ userId: USER, taskId: "resume", credential: "rotated-pat" }, "After resume", undefined);
      expect(store.computers[0]!.spec).toEqual({ ...original, desiredState: "Running" });
    } finally {
      await gateway.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("serializes resume with creation and refuses a second running Computer or invalid stored identity", async () => {
    const store = new FakeStore();
    const api = service(store);
    await api.create(caller, "alpha", { task: "one" });
    await store.setDesiredState(projectComputerName("alpha", "one"), "Stopped");
    await api.create(caller, "alpha", { task: "two" });
    await expect(api.create(caller, "alpha", { task: "one" })).rejects.toMatchObject({ status: 409 });
    expect(store.computers.find(computer => computer.spec?.task === "one")?.spec?.desiredState).toBe("Stopped");
    await store.setDesiredState(projectComputerName("alpha", "two"), "Stopped");
    const results = await Promise.allSettled([
      api.create(caller, "alpha", { task: "one" }),
      api.create(caller, "alpha", { task: "two" }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(store.computers.filter(computer => computer.spec?.desiredState === "Running")).toHaveLength(1);
    const stopped = store.computers.find(computer => computer.spec?.desiredState === "Stopped")!;
    stopped.spec!.subPath = "users/other/tasks/conflict/conflict";
    await expect(api.create(caller, "alpha", { task: stopped.spec!.task! })).rejects.toMatchObject({ status: 409 });
    expect(stopped.spec!.desiredState).toBe("Stopped");
  });

  it("records authenticated creation and idempotent use as real activity", async () => {
    const store = new FakeStore();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const api = new ProjectWorkspaceService({ store, classRef: "project-fixed", now: () => now });
    await api.create(caller, "alpha", { task: "active" });
    expect(store.computers[0]?.metadata?.annotations?.["mausbot.io/authenticated-activity-at"]).toBe("2026-01-01T00:00:00.000Z");
    now = Date.parse("2026-01-01T00:45:00Z");
    await api.create(caller, "alpha", { task: "active" });
    expect(store.computers[0]?.metadata?.annotations?.["mausbot.io/authenticated-activity-at"]).toBe("2026-01-01T00:45:00.000Z");
    expect(PROJECT_IDLE_TIMEOUT_MINUTES).toBe(60);
  });
});
