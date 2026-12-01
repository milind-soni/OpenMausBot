import { describe, expect, it } from "vitest";

import {
  EMPTY_POLICY,
  departmentVisibility,
  followRenames,
  parseMembers,
  parseRoleIds,
  parseStoredPolicy,
  plan,
  rolesOf,
  slugRoleId,
  type DepartmentAccessPolicy,
} from "./policy.ts";

const policy = (over: Partial<DepartmentAccessPolicy> = {}): DepartmentAccessPolicy => ({
  ...EMPTY_POLICY,
  roles: [
    { id: "devops", name: "DevOps", members: ["ana@acme.com", "@ops.acme.com"] },
    { id: "infra", name: "Infra", members: ["raj@acme.com"] },
    { id: "empty", name: "Empty", members: [] },
  ],
  departments: {},
  managed: {},
  ...over,
});

describe("department visibility", () => {
  it("leaves a department with no entry unmanaged", () => {
    expect(departmentVisibility(policy(), "DevOps")).toBeNull();
  });

  it("unions the members of every role given the department", () => {
    expect(departmentVisibility(policy({ departments: { DevOps: ["devops", "infra"] } }), "DevOps"))
      .toEqual({ people: ["@ops.acme.com", "ana@acme.com", "raj@acme.com"] });
  });

  it("is admins only when the roles name nobody, never everyone", () => {
    expect(departmentVisibility(policy({ departments: { DevOps: ["empty"] } }), "DevOps")).toBe("admins");
    expect(departmentVisibility(policy({ departments: { DevOps: [] } }), "DevOps")).toBe("admins");
  });
});

describe("plan", () => {
  const bots = [
    { id: "b1", section: "DevOps", visibility: "everyone" as const },
    { id: "b2", section: "Infra", visibility: "everyone" as const },
    { id: "b3", section: "", visibility: { people: ["x@acme.com"] } },
  ];

  it("restricts only the bots of managed departments and remembers what they had", () => {
    const result = plan(policy({ departments: { DevOps: ["devops"] } }), bots);
    expect(result.changes).toEqual([{ botId: "b1", visibility: { people: ["@ops.acme.com", "ana@acme.com"] } }]);
    expect(result.managed).toEqual({ b1: "everyone" });
  });

  it("keeps DevOps and Infra apart", () => {
    const result = plan(policy({ departments: { DevOps: ["devops"], Infra: ["infra"] } }), bots);
    expect(result.changes).toContainEqual({ botId: "b2", visibility: { people: ["raj@acme.com"] } });
    expect(result.changes.find((c) => c.botId === "b1")?.visibility).not.toEqual(expect.objectContaining({ people: expect.arrayContaining(["raj@acme.com"]) }));
  });

  it("gives a bot back its earlier visibility when its department is no longer managed", () => {
    const restricted = [{ id: "b1", section: "DevOps", visibility: { people: ["ana@acme.com"] } }];
    const result = plan(policy({ managed: { b1: "everyone" } }), restricted);
    expect(result.changes).toEqual([{ botId: "b1", visibility: "everyone" }]);
    expect(result.managed).toEqual({});
  });

  it("restores a bot moved out of a managed department", () => {
    const moved = [{ id: "b1", section: "Sales", visibility: { people: ["ana@acme.com"] } }];
    const result = plan(policy({ departments: { DevOps: ["devops"] }, managed: { b1: { people: ["x@acme.com"] } } }), moved);
    expect(result.changes).toEqual([{ botId: "b1", visibility: { people: ["x@acme.com"] } }]);
  });

  it("writes nothing when bots already match", () => {
    const p = policy({ departments: { DevOps: ["devops"] }, managed: { b1: "everyone" } });
    const matching = [{ id: "b1", section: "DevOps", visibility: { people: ["ana@acme.com", "@ops.acme.com"] } }];
    expect(plan(p, matching).changes).toEqual([]);
  });

  it("keeps the first remembered visibility across later syncs", () => {
    const p = policy({ departments: { DevOps: ["devops"] }, managed: { b1: "admins" } });
    expect(plan(p, [{ id: "b1", section: "DevOps", visibility: "everyone" }]).managed).toEqual({ b1: "admins" });
  });

  it("forgets deleted bots", () => {
    expect(plan(policy({ departments: { DevOps: ["devops"] }, managed: { gone: "everyone" } }), []).managed).toEqual({});
  });
});

describe("renames", () => {
  it("follows a managed department to its new name", () => {
    const next = followRenames(policy({ departments: { DevOps: ["devops"] } }), ["DevOps", "Infra"], ["Platform", "Infra"]);
    expect(next.departments).toEqual({ Platform: ["devops"] });
  });

  it("does not guess when more than one department changed", () => {
    const p = policy({ departments: { DevOps: ["devops"] } });
    expect(followRenames(p, ["DevOps"], ["A", "B"])).toBe(p);
  });
});

describe("parsing", () => {
  it("normalizes and dedupes members, refusing anything not an address", () => {
    expect(parseMembers([" Ana@Acme.com", "ana@acme.com", "@ops.acme.com", ""])).toEqual({ ok: true, value: ["ana@acme.com", "@ops.acme.com"] });
    expect(parseMembers(["not an email"]).ok).toBe(false);
  });

  it("refuses unknown role ids", () => {
    expect(parseRoleIds(["devops", "nope"], policy()).ok).toBe(false);
    expect(parseRoleIds(["devops", "devops"], policy())).toEqual({ ok: true, value: ["devops"] });
  });

  it("throws on a damaged stored file so the caller fails closed", () => {
    expect(() => parseStoredPolicy({ version: 1, roles: "x" })).toThrow();
  });

  it("makes unique role ids", () => {
    expect(slugRoleId("Dev Ops!", new Set(["dev-ops"]))).toBe("dev-ops-2");
  });

  it("lists a person's roles, domain entries included", () => {
    expect(rolesOf(policy(), "lee@ops.acme.com").map((r) => r.id)).toEqual(["devops"]);
  });
});
