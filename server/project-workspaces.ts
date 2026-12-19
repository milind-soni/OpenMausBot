import { createHash, randomBytes } from "node:crypto";
import * as k8s from "@kubernetes/client-node";

export const PROJECT_API_VERSION = "mausbot.io/v1alpha1";
export const PROJECT_IDLE_TIMEOUT_MINUTES = 60;
export const PROJECT_RUNNING_LIMIT = 1;
export const PROJECT_TOTAL_LIMIT = 3;
export const PROJECT_COMPUTER_LABEL = "mausbot.io/project-workspace";

const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const TASK = /^[a-z0-9](?:[-a-z0-9]{0,62}[a-z0-9])?$/;
const PERSON = /^p_[A-Za-z0-9_-]{22}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_HASH = /^[0-9a-f]{64}$/;

export interface ProjectResource {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  spec?: { entraGroupId?: string; persistence?: { reclaimPolicy?: "Retain" } };
}

export interface ProjectComputerSpec {
  classRef: string;
  owner: { kind: "user"; id: string };
  projectRef: string;
  user: string;
  task: string;
  worktree: string;
  subPath: string;
  desiredState: "Running" | "Stopped";
  idleTimeoutMinutes: 60;
  persistence: { claimName: string; reclaimPolicy: "Retain" };
  gatewayTokenHash: string;
}

export interface ProjectComputer {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    finalizers?: string[];
  };
  spec?: Omit<Partial<ProjectComputerSpec>, "owner" | "persistence"> & {
    owner?: { kind: "bot" | "user"; id: string };
    persistence?: { claimName: string; reclaimPolicy?: "Retain" };
    image?: unknown;
    class?: unknown;
    path?: unknown;
  };
  status?: { phase?: string; lastActivityAt?: string };
}

export interface ProjectWorkspaceStore {
  getProject(name: string): Promise<ProjectResource | null>;
  listComputers(): Promise<ProjectComputer[]>;
  createComputer(computer: ProjectComputer): Promise<void>;
  setDesiredState(name: string, desiredState: "Running" | "Stopped"): Promise<void>;
}

export interface ProjectCaller {
  person: string;
  authMethod?: string;
  entraGroups?: readonly string[];
}

export class ProjectWorkspaceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ProjectWorkspaceError";
    this.status = status;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function projectComputerName(projectRef: string, task: string): string {
  return `omb-p-${digest(`${projectRef}\0${task}`).slice(0, 40)}`;
}

export function projectClaimName(projectRef: string, user: string): string {
  return `omb-u-${digest(`${projectRef}\0${user}`).slice(0, 40)}`;
}

export function projectWorktree(projectRef: string, task: string): string {
  return `/workspaces/${projectRef}/${task}`;
}

export function projectSubPath(projectRef: string, task: string): string {
  return `${projectRef}/${task}`;
}

export function expectedProjectComputerSpec(input: {
  classRef: string;
  projectRef: string;
  user: string;
  task: string;
  desiredState: "Running" | "Stopped";
  gatewayTokenHash: string;
}): ProjectComputerSpec {
  return {
    classRef: input.classRef,
    owner: { kind: "user", id: input.user },
    projectRef: input.projectRef,
    user: input.user,
    task: input.task,
    worktree: projectWorktree(input.projectRef, input.task),
    subPath: projectSubPath(input.projectRef, input.task),
    desiredState: input.desiredState,
    idleTimeoutMinutes: PROJECT_IDLE_TIMEOUT_MINUTES,
    persistence: {
      claimName: projectClaimName(input.projectRef, input.user),
      reclaimPolicy: "Retain",
    },
    gatewayTokenHash: input.gatewayTokenHash,
  };
}

export function projectComputerProblem(computer: ProjectComputer, classRef: string): string | null {
  if (computer.apiVersion !== PROJECT_API_VERSION || computer.kind !== "Computer") return "object must be mausbot.io/v1alpha1 Computer";
  const name = computer.metadata?.name;
  const spec = computer.spec;
  if (!name || !DNS_LABEL.test(name) || !spec) return "metadata.name and spec are required";
  if (computer.metadata?.labels?.[PROJECT_COMPUTER_LABEL] !== "true") return "Project Computers must carry the explicit Project label";
  const allowed = new Set(["classRef", "owner", "projectRef", "user", "task", "worktree", "subPath", "desiredState", "idleTimeoutMinutes", "persistence", "gatewayTokenHash"]);
  const unknown = Object.keys(spec).find(key => !allowed.has(key));
  if (unknown) return `spec.${unknown} is controlled by the MausBot API`;
  if (!DNS_LABEL.test(spec.projectRef ?? "") || !PERSON.test(spec.user ?? "") || !TASK.test(spec.task ?? "")) return "invalid projectRef, user or task";
  if (name !== projectComputerName(spec.projectRef!, spec.task!)) return "metadata.name is not the deterministic Project task name";
  if (spec.classRef !== classRef) return "spec.classRef must use the configured ComputerClass";
  if (spec.owner?.kind !== "user" || spec.owner.id !== spec.user) return "spec.owner must be the Project user";
  if (spec.worktree !== projectWorktree(spec.projectRef!, spec.task!)) return "spec.worktree is not the deterministic Project path";
  if (spec.subPath !== projectSubPath(spec.projectRef!, spec.task!)) return "spec.subPath is not the deterministic Project path";
  if (spec.desiredState !== "Running" && spec.desiredState !== "Stopped") return "spec.desiredState must be Running or Stopped";
  if (spec.idleTimeoutMinutes !== PROJECT_IDLE_TIMEOUT_MINUTES) return "spec.idleTimeoutMinutes must be 60";
  if (spec.persistence?.claimName !== projectClaimName(spec.projectRef!, spec.user!) || spec.persistence.reclaimPolicy !== "Retain") return "Project persistence must use the deterministic claim and Retain";
  if (!TOKEN_HASH.test(spec.gatewayTokenHash ?? "")) return "spec.gatewayTokenHash must be a SHA-256 digest";
  return null;
}

function publicComputer(computer: ProjectComputer): unknown {
  const spec = computer.spec;
  if (!spec) return computer;
  const { gatewayTokenHash: _gatewayTokenHash, ...visible } = spec;
  return { ...computer, spec: visible };
}

interface ProjectWorkspaceServiceOptions {
  store: ProjectWorkspaceStore;
  classRef: string;
  now?: () => number;
  gatewayTokenHash?: (name: string) => Promise<string>;
}

export class ProjectWorkspaceService {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly options: ProjectWorkspaceServiceOptions;

  constructor(options: ProjectWorkspaceServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  private async serialized<T>(projectRef: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectRef) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    const tail = run.then(() => {}, () => {});
    this.locks.set(projectRef, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(projectRef) === tail) this.locks.delete(projectRef);
    }
  }

  private async authorize(caller: ProjectCaller, projectRef: string): Promise<ProjectResource> {
    if (caller.authMethod !== "entra-oidc") throw new ProjectWorkspaceError(403, "Project workspaces require Microsoft Entra sign-in");
    const project = await this.options.store.getProject(projectRef);
    const group = project?.spec?.entraGroupId;
    if (!project || !group || !UUID.test(group) || project.spec?.persistence?.reclaimPolicy !== "Retain") {
      throw new ProjectWorkspaceError(404, "No such Project");
    }
    if (!caller.entraGroups?.some(candidate => candidate.toLowerCase() === group.toLowerCase())) {
      throw new ProjectWorkspaceError(403, "You are not a member of this Project");
    }
    return project;
  }

  async create(caller: ProjectCaller, projectRef: string, input: { task: string }): Promise<{ status: number; computer: ProjectComputer }> {
    if (!DNS_LABEL.test(projectRef) || !TASK.test(input.task)) throw new ProjectWorkspaceError(400, "Project and task must be lowercase DNS labels");
    await this.authorize(caller, projectRef);
    return this.serialized(projectRef, async () => {
      await this.authorize(caller, projectRef);
      const name = projectComputerName(projectRef, input.task);
      const computers = await this.options.store.listComputers();
      const existing = computers.find(computer => computer.metadata?.name === name);
      if (existing) {
        if (existing.spec?.user !== caller.person) throw new ProjectWorkspaceError(409, "This Project task already has another writer");
        return { status: 200, computer: existing };
      }
      if (computers.some(computer => computer.spec?.projectRef === projectRef && computer.spec.task === input.task)) {
        throw new ProjectWorkspaceError(409, "This Project task already has another writer");
      }
      const owned = computers.filter(computer => computer.spec?.projectRef === projectRef && computer.spec.user === caller.person);
      if (owned.length >= PROJECT_TOTAL_LIMIT) throw new ProjectWorkspaceError(409, "Project workspace limit reached: at most three Computers per user");
      if (owned.some(computer => computer.spec?.desiredState === "Running")) {
        throw new ProjectWorkspaceError(409, "Stop your running Project Computer before creating another");
      }
      const gatewayTokenHash = this.options.gatewayTokenHash
        ? await this.options.gatewayTokenHash(name)
        : digest(randomBytes(32).toString("base64url"));
      const computer: ProjectComputer = {
        apiVersion: PROJECT_API_VERSION,
        kind: "Computer",
        metadata: { name, labels: { [PROJECT_COMPUTER_LABEL]: "true" } },
        spec: expectedProjectComputerSpec({
          classRef: this.options.classRef,
          projectRef,
          user: caller.person,
          task: input.task,
          desiredState: "Running",
          gatewayTokenHash,
        }),
      };
      const problem = projectComputerProblem(computer, this.options.classRef);
      if (problem) throw new ProjectWorkspaceError(500, problem);
      await this.options.store.createComputer(computer);
      return { status: 201, computer };
    });
  }

  async stopIdle(): Promise<number> {
    const computers = await this.options.store.listComputers();
    const now = this.now();
    let stopped = 0;
    for (const computer of computers) {
      const spec = computer.spec;
      const name = computer.metadata?.name;
      if (!name || spec?.projectRef === undefined || spec.desiredState !== "Running") continue;
      const activity = computer.status?.lastActivityAt ?? computer.metadata?.creationTimestamp;
      const at = activity === undefined ? Number.NaN : Date.parse(activity);
      if (!Number.isFinite(at) || now - at < PROJECT_IDLE_TIMEOUT_MINUTES * 60_000) continue;
      await this.options.store.setDesiredState(name, "Stopped");
      stopped++;
    }
    return stopped;
  }
}

function kubernetesStatus(error: unknown): number | undefined {
  const value = error as { code?: number; statusCode?: number };
  return value.code ?? value.statusCode;
}

export class KubernetesProjectWorkspaceStore implements ProjectWorkspaceStore {
  private readonly api: k8s.CustomObjectsApi;
  private readonly namespace: string;
  constructor(kubeConfig: k8s.KubeConfig, namespace: string) {
    this.api = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
    this.namespace = namespace;
  }

  async getProject(name: string): Promise<ProjectResource | null> {
    try {
      return await this.api.getNamespacedCustomObject({ group: "mausbot.io", version: "v1alpha1", namespace: this.namespace, plural: "projects", name }) as ProjectResource;
    } catch (error) {
      if (kubernetesStatus(error) === 404) return null;
      throw error;
    }
  }

  async listComputers(): Promise<ProjectComputer[]> {
    const result = await this.api.listNamespacedCustomObject({ group: "mausbot.io", version: "v1alpha1", namespace: this.namespace, plural: "computers" }) as { items?: ProjectComputer[] };
    return result.items ?? [];
  }

  async createComputer(computer: ProjectComputer): Promise<void> {
    try {
      await this.api.createNamespacedCustomObject({ group: "mausbot.io", version: "v1alpha1", namespace: this.namespace, plural: "computers", body: computer });
    } catch (error) {
      if (kubernetesStatus(error) === 409) throw new ProjectWorkspaceError(409, "This Project task was created concurrently; retry the request");
      throw error;
    }
  }

  async setDesiredState(name: string, desiredState: "Running" | "Stopped"): Promise<void> {
    await this.api.patchNamespacedCustomObject({
      group: "mausbot.io", version: "v1alpha1", namespace: this.namespace, plural: "computers", name,
      body: [{ op: "replace", path: "/spec/desiredState", value: desiredState }],
    });
  }
}

export function projectComputerResponse(computer: ProjectComputer): unknown {
  return publicComputer(computer);
}
