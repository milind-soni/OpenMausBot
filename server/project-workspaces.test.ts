import { describe, expect, it, vi } from "vitest";
import { validateComputerSpec } from "../packages/computer-controller/src/validation.ts";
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
  async setDesiredState(name: string, desiredState: "Running" | "Stopped") {
    const computer = this.computers.find(candidate => candidate.metadata?.name === name);
    if (computer) computer.spec!.desiredState = desiredState;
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

  it("stops a Running Computer at sixty idle minutes without deleting it", async () => {
    const store = new FakeStore();
    const now = Date.parse("2026-01-01T01:00:00Z");
    await service(store, now).create(caller, "alpha", { task: "idle" });
    store.computers[0]!.metadata!.creationTimestamp = "2026-01-01T00:00:00Z";
    expect(await service(store, now).stopIdle()).toBe(1);
    expect(store.computers[0]?.spec?.desiredState).toBe("Stopped");
    expect(store.computers).toHaveLength(1);
    expect(PROJECT_IDLE_TIMEOUT_MINUTES).toBe(60);
  });

  it("uses recent controller activity and leaves active Computers running", async () => {
    const store = new FakeStore();
    const now = Date.parse("2026-01-01T01:00:00Z");
    await service(store, now).create(caller, "alpha", { task: "active" });
    store.computers[0]!.metadata!.creationTimestamp = "2026-01-01T00:00:00Z";
    store.computers[0]!.status = { lastActivityAt: "2026-01-01T00:30:01Z" };
    expect(await service(store, now).stopIdle()).toBe(0);
    expect(store.computers[0]?.spec?.desiredState).toBe("Running");
  });
});
