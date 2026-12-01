import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BotVisibility } from "../../../shared/wire.ts";
import { policyFile } from "./file.ts";
import { DepartmentAccess, type AccessBot, type DepartmentAccessStore } from "./service.ts";

class FakeStore implements DepartmentAccessStore {
  bots: AccessBot[];
  sections: string[];
  private listeners = new Set<(change: { type: string }) => void>();
  constructor(bots: AccessBot[], sections: string[]) {
    this.bots = bots;
    this.sections = sections;
  }
  patchBot(id: string, patch: { visibility: BotVisibility }) {
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) return null;
    Object.assign(bot, patch);
    this.emit({ type: "bot" });
    return bot;
  }
  onChange(listener: (change: { type: string }) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(change: { type: string }) {
    for (const listener of Array.from(this.listeners)) listener(change);
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
let dir: string;
let moved: string[][];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "g99-access-"));
  moved = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(bots: AccessBot[], sections = ["DevOps", "Infra"]) {
  const store = new FakeStore(bots, sections);
  const access = new DepartmentAccess({ dataDir: dir, store, audienceMoved: (ids) => moved.push([...ids]) });
  access.start();
  return { store, access };
}

function devopsAndInfra(access: DepartmentAccess) {
  const devops = access.createRole({ name: "DevOps", members: ["ana@acme.com"] });
  const infra = access.createRole({ name: "Infra", members: ["raj@acme.com"] });
  if (!devops.ok || !infra.ok) throw new Error("roles");
  access.setDepartment({ department: "DevOps", roles: [devops.value.id] });
  access.setDepartment({ department: "Infra", roles: [infra.value.id] });
  return { devops: devops.value, infra: infra.value };
}

describe("DepartmentAccess", () => {
  it("restricts each department's bots to its roles and tells the apps", () => {
    const { store, access } = setup([
      { id: "d1", name: "Deployer", section: "DevOps" },
      { id: "i1", name: "Netbot", section: "Infra" },
      { id: "g1", name: "Helper" },
    ]);
    devopsAndInfra(access);
    expect(store.bots.find((b) => b.id === "d1")?.visibility).toEqual({ people: ["ana@acme.com"] });
    expect(store.bots.find((b) => b.id === "i1")?.visibility).toEqual({ people: ["raj@acme.com"] });
    expect(store.bots.find((b) => b.id === "g1")?.visibility).toBeUndefined();
    expect(moved.flat()).toEqual(["d1", "i1"]);
  });

  it("restricts a bot created in, or moved into, a managed department", async () => {
    const { store, access } = setup([]);
    devopsAndInfra(access);
    store.bots.push({ id: "new", name: "New", section: "DevOps", visibility: "everyone" });
    store.emit({ type: "bot" });
    await flush();
    expect(store.bots[0]?.visibility).toEqual({ people: ["ana@acme.com"] });
    store.bots[0]!.section = "Infra";
    store.emit({ type: "bot" });
    await flush();
    expect(store.bots[0]?.visibility).toEqual({ people: ["raj@acme.com"] });
  });

  it("gives bots back their earlier visibility when the restriction is lifted", () => {
    const { store, access } = setup([{ id: "d1", name: "Deployer", section: "DevOps", visibility: { people: ["boss@acme.com"] } }]);
    devopsAndInfra(access);
    expect(store.bots[0]?.visibility).toEqual({ people: ["ana@acme.com"] });
    access.setDepartment({ department: "DevOps", roles: null });
    expect(store.bots[0]?.visibility).toEqual({ people: ["boss@acme.com"] });
  });

  it("keeps a department admins-only when its last role is deleted", () => {
    const { store, access } = setup([{ id: "d1", name: "Deployer", section: "DevOps" }]);
    const { devops } = devopsAndInfra(access);
    access.deleteRole(devops.id);
    expect(store.bots[0]?.visibility).toBe("admins");
  });

  it("updates every bot when a role's members change", () => {
    const { store, access } = setup([{ id: "d1", name: "Deployer", section: "DevOps" }]);
    const { devops } = devopsAndInfra(access);
    access.updateRole(devops.id, { members: ["ana@acme.com", "@ops.acme.com"] });
    expect(store.bots[0]?.visibility).toEqual({ people: ["@ops.acme.com", "ana@acme.com"] });
  });

  it("follows a renamed department", async () => {
    const { store, access } = setup([{ id: "d1", name: "Deployer", section: "DevOps" }]);
    devopsAndInfra(access);
    store.sections = ["Platform", "Infra"];
    store.bots[0]!.section = "Platform";
    store.emit({ type: "sections" });
    await flush();
    expect(access.state().departments.find((d) => d.name === "Platform")?.roles).toEqual(["devops"]);
    expect(store.bots[0]?.visibility).toEqual({ people: ["ana@acme.com"] });
  });

  it("survives a restart from its file", () => {
    const first = setup([{ id: "d1", name: "Deployer", section: "DevOps" }]);
    devopsAndInfra(first.access);
    first.access.close();
    const saved = JSON.parse(readFileSync(policyFile(dir), "utf8"));
    expect(saved.managed).toEqual({ d1: "everyone" });
    const again = new DepartmentAccess({ dataDir: dir, store: first.store, audienceMoved: () => {} });
    again.setDepartment({ department: "DevOps", roles: null });
    expect(first.store.bots[0]?.visibility).toBe("everyone");
  });

  it("fails closed on a damaged file: no bot changes and every edit is refused", () => {
    mkdirSync(join(dir, "growth99"), { recursive: true });
    writeFileSync(policyFile(dir), "{ not json");
    const { store, access } = setup([{ id: "d1", name: "Deployer", section: "DevOps", visibility: { people: ["ana@acme.com"] } }]);
    expect(access.broken).toMatch(/could not be read/);
    expect(access.createRole({ name: "X" })).toMatchObject({ ok: false, status: 503 });
    expect(store.bots[0]?.visibility).toEqual({ people: ["ana@acme.com"] });
  });

  it("refuses unknown departments and roles", () => {
    const { access } = setup([]);
    expect(access.setDepartment({ department: "Nope", roles: [] })).toMatchObject({ ok: false, status: 404 });
    expect(access.setDepartment({ department: "DevOps", roles: ["ghost"] }).ok).toBe(false);
    expect(access.createRole({ name: "A", members: ["bad"] }).ok).toBe(false);
  });

  it("manages General, the bots with no department", () => {
    const { store, access } = setup([{ id: "g1", name: "Helper" }]);
    const role = access.createRole({ name: "Everyone at Acme", members: ["@acme.com"] });
    if (!role.ok) throw new Error("role");
    access.setDepartment({ department: "", roles: [role.value.id] });
    expect(store.bots[0]?.visibility).toEqual({ people: ["@acme.com"] });
  });
});
