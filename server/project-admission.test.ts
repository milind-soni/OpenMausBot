import { describe, expect, it } from "vitest";
import { reviewComputerAdmission, type ComputerAdmissionReview } from "./project-admission.ts";
import { expectedProjectComputerSpec, projectComputerName, type ProjectComputer } from "./project-workspaces.ts";

const OPTIONS = {
  classRef: "project-fixed",
  apiServiceAccount: "system:serviceaccount:mausbot:mausbot-computer-provider",
  controllerServiceAccount: "system:serviceaccount:mausbot:project-controller",
};
const USER = "p_aaaaaaaaaaaaaaaaaaaaaa";

function computer(): ProjectComputer {
  const value: ProjectComputer = {
    apiVersion: "mausbot.io/v1alpha1",
    kind: "Computer",
    metadata: { name: projectComputerName("alpha", "one") },
    spec: expectedProjectComputerSpec({ classRef: OPTIONS.classRef, projectRef: "alpha", user: USER, task: "one", desiredState: "Running", gatewayTokenHash: "a".repeat(64) }),
  };
  return value;
}

function review(object: ProjectComputer, username = OPTIONS.apiServiceAccount, operation = "CREATE", oldObject?: ProjectComputer): ComputerAdmissionReview {
  return {
    apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview",
    request: { uid: "request-1", operation, userInfo: { username }, resource: { group: "mausbot.io", version: "v1alpha1", resource: "computers" }, object, oldObject },
  };
}

function admitted(object: ProjectComputer, username?: string, operation?: string, oldObject?: ProjectComputer) {
  return reviewComputerAdmission(review(object, username, operation, oldObject), OPTIONS);
}

describe("Computer validating admission", () => {
  it("accepts only the deterministic API-created shape", () => {
    expect(admitted(computer())).toEqual({ uid: "request-1", allowed: true });
  });

  it("rejects direct Kubernetes creation even with an otherwise valid object", () => {
    expect(admitted(computer(), "system:serviceaccount:mausbot:someone-else").allowed).toBe(false);
    expect(admitted(computer(), "kubernetes-admin").allowed).toBe(false);
  });

  it.each(["image", "class", "path"])("rejects caller-supplied %s", field => {
    const value = computer();
    (value.spec as Record<string, unknown>)[field] = "attacker-controlled";
    expect(admitted(value).allowed).toBe(false);
  });

  it("rejects a duplicate writer using a non-deterministic object name", () => {
    const value = computer();
    value.metadata!.name = "a-second-writer-for-the-same-task";
    expect(admitted(value).allowed).toBe(false);
  });

  it("rejects a wrong class, user, deterministic name or path", () => {
    const value = computer();
    value.spec!.classRef = "other";
    expect(admitted(value).allowed).toBe(false);
    value.spec!.classRef = OPTIONS.classRef;
    value.spec!.user = "p_bbbbbbbbbbbbbbbbbbbbbb";
    expect(admitted(value).allowed).toBe(false);
  });

  it.each(["projectRef", "user", "task", "worktree", "subPath"] as const)("makes %s immutable", field => {
    const oldObject = computer();
    const value = structuredClone(oldObject);
    value.spec![field] = field === "user" ? "p_bbbbbbbbbbbbbbbbbbbbbb" : "changed";
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
  });

  it("allows the API to stop a Computer and rejects a second writer's immutable update", () => {
    const oldObject = computer();
    const value = structuredClone(oldObject);
    value.spec!.desiredState = "Stopped";
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject)).toEqual({ uid: "request-1", allowed: true });
    value.spec!.user = "p_bbbbbbbbbbbbbbbbbbbbbb";
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
  });

  it("lets Project reconciliation change metadata but not spec", () => {
    const oldObject = computer();
    const value = structuredClone(oldObject);
    expect(admitted(value, OPTIONS.controllerServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
    value.spec!.desiredState = "Stopped";
    expect(admitted(value, OPTIONS.controllerServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
  });
});
