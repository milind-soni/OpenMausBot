import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

interface Rule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
}

const role = (path: string) => parse(readFileSync(path, "utf8")) as { rules: Rule[] };

function allows(rules: Rule[], request: { resource: string; verb: string; name?: string }): boolean {
  return rules.some(rule => rule.resources.includes(request.resource) && rule.verbs.includes(request.verb) &&
    (rule.resourceNames === undefined || (request.name !== undefined && rule.resourceNames.includes(request.name))));
}

describe("Project workspace RBAC", () => {
  it("gives the API custom-resource access only, never Pods, PVCs, Secrets or exec", () => {
    const api = readFileSync("deploy/kubernetes/templates/computerprovider-rbac.yaml", "utf8");
    expect(api).toContain('resources: ["projects"]');
    expect(api).toContain('resources: ["computers"]');
    expect(api).not.toContain('resources: ["pods"]');
    expect(api).not.toContain("persistentvolumeclaims");
    expect(api).not.toContain("secrets");
    expect(api).not.toContain("pods/exec");
  });

  it("keeps Project reconciliation unable to delete any PVC", () => {
    const project = role("packages/computer-controller/config/role.yaml");
    expect(allows(project.rules, { resource: "persistentvolumeclaims", verb: "delete", name: "project-project-uid" })).toBe(false);
    expect(project.rules.flatMap(rule => rule.resources)).not.toContain("secrets");
    expect(project.rules.flatMap(rule => rule.resources)).not.toContain("pods/exec");
  });

  it("isolates legacy Delete cleanup from Project resources and activity identity management", () => {
    const legacy = role("packages/computer-controller/config/legacy_role.yaml");
    expect(allows(legacy.rules, { resource: "persistentvolumeclaims", verb: "delete", name: "omb-bot-one" })).toBe(true);
    expect(allows(legacy.rules, { resource: "projects", verb: "patch", name: "alpha" })).toBe(false);
    expect(allows(legacy.rules, { resource: "roles", verb: "create", name: "computer-activity-one" })).toBe(false);
    expect(allows(legacy.rules, { resource: "serviceaccounts", verb: "create", name: "computer-activity-one" })).toBe(false);
  });
});
