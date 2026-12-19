import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const role = (path: string) => parse(readFileSync(path, "utf8")) as { rules: Array<{ resources: string[]; verbs: string[] }> };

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

  it("retains exercised legacy PVC rights while Project reconciliation has its own Role", () => {
    const computer = role("packages/computer-controller/config/role.yaml");
    const project = role("packages/computer-controller/config/project_role.yaml");
    const legacyPvc = computer.rules.find(rule => rule.resources.includes("persistentvolumeclaims"));
    expect(legacyPvc?.verbs).toEqual(expect.arrayContaining(["get", "create", "patch", "delete"]));
    expect(project.rules.filter(rule => rule.resources.includes("persistentvolumeclaims"))).toHaveLength(1);
    expect(project.rules.flatMap(rule => rule.resources)).not.toContain("secrets");
    expect(project.rules.flatMap(rule => rule.resources)).not.toContain("pods/exec");
  });
});
