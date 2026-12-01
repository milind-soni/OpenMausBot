import type { BotVisibility } from "../../../shared/wire.ts";
import { readPolicy, writePolicy } from "./file.ts";
import {
  departmentKey,
  followRenames,
  parseMembers,
  parseRoleIds,
  parseRoleName,
  plan,
  slugRoleId,
  type DepartmentAccessPolicy,
  type Role,
  MAX_ROLES,
} from "./policy.ts";

export interface AccessBot {
  id: string;
  name: string;
  section?: string;
  visibility?: BotVisibility;
}

export interface DepartmentAccessStore {
  readonly bots: readonly AccessBot[];
  readonly sections: readonly string[];
  patchBot(id: string, patch: { visibility: BotVisibility }): unknown;
  onChange(listener: (change: { type: string }) => void): () => void;
}

export interface AuditRow {
  action: string;
  target?: { kind: string; id?: string; name?: string };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface DepartmentAccessDeps {
  dataDir: string;
  store: DepartmentAccessStore;
  /** Tells every open app that who sees these bots changed (rooms, departments, members' streams reload). */
  audienceMoved(botIds: readonly string[]): void;
  log?(line: string): void;
}

export interface DepartmentView {
  name: string;
  roles: string[] | null;
  bots: number;
}

export interface DepartmentAccessState {
  roles: Role[];
  departments: DepartmentView[];
}

export type Failure = { ok: false; error: string; status?: number };
export type Mutation<T> = Failure | { ok: true; value: T; audit: AuditRow };
type Edit<T> = Failure | { ok: true; value: T; policy: DepartmentAccessPolicy; audit: AuditRow };

export class DepartmentAccess {
  private policy: DepartmentAccessPolicy | null = null;
  private brokenReason: string | null = null;
  private sections: string[];
  private scheduled = false;
  private stop: (() => void) | null = null;

  private readonly deps: DepartmentAccessDeps;

  constructor(deps: DepartmentAccessDeps) {
    this.deps = deps;
    this.sections = [...deps.store.sections];
    try {
      this.policy = readPolicy(deps.dataDir);
    } catch (error) {
      this.brokenReason = `growth99/department-access.json could not be read (${(error as Error).message}); bots keep their current visibility until it is fixed`;
      deps.log?.(`[growth99] ${this.brokenReason}`);
    }
  }

  start(): void {
    this.sync();
    this.stop = this.deps.store.onChange((change) => {
      if (change.type === "bot" || change.type === "bot.deleted" || change.type === "sections") this.schedule();
    });
  }

  close(): void {
    this.stop?.();
    this.stop = null;
  }

  get broken(): string | null {
    return this.brokenReason;
  }

  state(): DepartmentAccessState {
    const policy = this.policy;
    const names = ["", ...this.deps.store.sections.map(departmentKey).filter(Boolean)];
    const departments = [...new Set(names)].map((name) => ({
      name,
      roles: policy?.departments[name] ?? null,
      bots: this.deps.store.bots.filter((bot) => departmentKey(bot.section) === name).length,
    }));
    return { roles: policy?.roles ?? [], departments };
  }

  createRole(body: { name?: unknown; members?: unknown }): Mutation<Role> {
    return this.change((policy) => {
      if (policy.roles.length >= MAX_ROLES) return { ok: false, error: `at most ${MAX_ROLES} roles` };
      const name = parseRoleName(body.name);
      if (!name.ok) return name;
      if (policy.roles.some((role) => role.name.toLowerCase() === name.value.toLowerCase())) return { ok: false, error: `a role named "${name.value}" already exists` };
      const members = parseMembers(body.members ?? []);
      if (!members.ok) return members;
      const role: Role = { id: slugRoleId(name.value, new Set(policy.roles.map((r) => r.id))), name: name.value, members: members.value };
      return { ok: true, value: role, policy: { ...policy, roles: [...policy.roles, role] },
        audit: { action: "department-access.role.create", target: { kind: "role", id: role.id, name: role.name }, after: { members: role.members } } };
    });
  }

  updateRole(id: string, body: { name?: unknown; members?: unknown }): Mutation<Role> {
    return this.change((policy) => {
      const current = policy.roles.find((role) => role.id === id);
      if (!current) return { ok: false, error: "no such role", status: 404 };
      let next = current;
      if (body.name !== undefined) {
        const name = parseRoleName(body.name);
        if (!name.ok) return name;
        if (policy.roles.some((role) => role.id !== id && role.name.toLowerCase() === name.value.toLowerCase())) return { ok: false, error: `a role named "${name.value}" already exists` };
        next = { ...next, name: name.value };
      }
      if (body.members !== undefined) {
        const members = parseMembers(body.members);
        if (!members.ok) return members;
        next = { ...next, members: members.value };
      }
      return { ok: true, value: next, policy: { ...policy, roles: policy.roles.map((role) => (role.id === id ? next : role)) },
        audit: { action: "department-access.role.update", target: { kind: "role", id, name: next.name },
          before: { name: current.name, members: current.members }, after: { name: next.name, members: next.members } } };
    });
  }

  /** A department left with no role stays restricted, to admins only: deleting a role never shows its bots to everyone. */
  deleteRole(id: string): Mutation<{ id: string }> {
    return this.change((policy) => {
      const current = policy.roles.find((role) => role.id === id);
      if (!current) return { ok: false, error: "no such role", status: 404 };
      const departments = Object.fromEntries(Object.entries(policy.departments).map(([name, ids]) => [name, ids.filter((other) => other !== id)]));
      return { ok: true, value: { id }, policy: { ...policy, roles: policy.roles.filter((role) => role.id !== id), departments },
        audit: { action: "department-access.role.delete", target: { kind: "role", id, name: current.name }, before: { members: current.members } } };
    });
  }

  /** `roles: null` lifts the department's restriction: its bots get back what they had before. */
  setDepartment(body: { department?: unknown; roles?: unknown }): Mutation<DepartmentView> {
    return this.change((policy) => {
      if (typeof body.department !== "string") return { ok: false, error: "department is required (\"\" for General)" };
      const name = departmentKey(body.department);
      if (name && !this.deps.store.sections.map(departmentKey).includes(name)) return { ok: false, error: "no such department", status: 404 };
      const before = policy.departments[name] ?? null;
      let departments: Record<string, string[]>;
      if (body.roles === null) {
        const { [name]: _removed, ...rest } = policy.departments;
        departments = rest;
      } else {
        const ids = parseRoleIds(body.roles, policy);
        if (!ids.ok) return ids;
        departments = { ...policy.departments, [name]: ids.value };
      }
      const roles = departments[name] ?? null;
      const bots = this.deps.store.bots.filter((bot) => departmentKey(bot.section) === name).length;
      return { ok: true, value: { name, roles, bots }, policy: { ...policy, departments },
        audit: { action: "department-access.department.update", target: { kind: "department", name: name || "General" }, before: { roles: before }, after: { roles } } };
    });
  }

  private change<T>(edit: (policy: DepartmentAccessPolicy) => Edit<T>): Mutation<T> {
    if (!this.policy) return { ok: false, error: this.brokenReason ?? "department access is not available", status: 503 };
    const result = edit(this.policy);
    if (!result.ok) return result;
    this.apply(result.policy);
    return { ok: true, value: result.value, audit: result.audit };
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.sync();
    });
  }

  private sync(): void {
    if (!this.policy) return;
    const current = [...this.deps.store.sections];
    const renamed = followRenames(this.policy, this.sections, current);
    this.sections = current;
    this.apply(renamed);
  }

  /** Saves the policy, with what each restricted bot had before, ahead of touching any bot: a crash in between leaves
   * the next start to finish the writes, never a restricted bot nobody can give back. */
  private apply(next: DepartmentAccessPolicy): void {
    const { changes, managed } = plan(next, this.deps.store.bots);
    const saved: DepartmentAccessPolicy = { ...next, managed };
    if (JSON.stringify(saved) !== JSON.stringify(this.policy)) writePolicy(this.deps.dataDir, saved);
    this.policy = saved;
    const moved: string[] = [];
    for (const change of changes) {
      try {
        if (this.deps.store.patchBot(change.botId, { visibility: change.visibility })) moved.push(change.botId);
      } catch (error) {
        this.deps.log?.(`[growth99] could not update who sees bot ${change.botId}: ${(error as Error).message}`);
      }
    }
    if (moved.length) this.deps.audienceMoved(moved);
  }
}
