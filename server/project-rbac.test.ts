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

  it("limits Project Pod activity credentials to Computer status patches", () => {
    const activity = role("packages/computer-controller/config/project_activity_role.yaml");
    expect(activity.rules).toEqual([{ apiGroups: ["mausbot.io"], resources: ["computers/status"], verbs: ["patch"] }]);
  });

  it("limits the combined controller to Retain-safe PVC operations", () => {
    const computer = role("packages/computer-controller/config/role.yaml");
    const pvc = computer.rules.find(rule => rule.resources.includes("persistentvolumeclaims"));
    expect(pvc?.verbs).toEqual(expect.arrayContaining(["get", "create", "patch"]));
    expect(pvc?.verbs).not.toContain("delete");
    expect(computer.rules.flatMap(rule => rule.resources)).not.toContain("secrets");
    expect(computer.rules.flatMap(rule => rule.resources)).not.toContain("pods/exec");
  });
});
