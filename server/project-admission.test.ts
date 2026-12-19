import { describe, expect, it } from "vitest";
import { reviewComputerAdmission, type ComputerAdmissionReview } from "./project-admission.ts";
import { expectedProjectComputerSpec, projectComputerName, type ProjectComputer } from "./project-workspaces.ts";
import { reconcile, type ObservedState } from "../packages/computer-controller/src/reconciler.ts";
import type { Computer } from "../packages/computer-controller/src/types.ts";

const OPTIONS = {
  classRef: "project-fixed",
  apiServiceAccount: "system:serviceaccount:mausbot:mausbot-computer-provider",
  controllerServiceAccount: "system:serviceaccount:mausbot:project-controller",
  legacyControllerServiceAccount: "system:serviceaccount:mausbot:legacy-computer-controller",
};
const USER = "p_aaaaaaaaaaaaaaaaaaaaaa";

function computer(): ProjectComputer {
  const value: ProjectComputer = {
    apiVersion: "mausbot.io/v1alpha1",
    kind: "Computer",
    metadata: { name: projectComputerName("alpha", "one"), labels: { "mausbot.io/project-workspace": "true" } },
    spec: expectedProjectComputerSpec({ classRef: OPTIONS.classRef, projectRef: "alpha", user: USER, task: "one", desiredState: "Running", gatewayTokenHash: "a".repeat(64) }),
  };
  return value;
}

function legacyComputer(): ProjectComputer {
  return {
    apiVersion: "mausbot.io/v1alpha1",
    kind: "Computer",
    metadata: { name: "omb-bot-deadbeef" },
    spec: {
      classRef: "legacy-class",
      owner: { kind: "bot", id: "bot-1" },
      desiredState: "Running",
      persistence: { claimName: "omb-bot-deadbeef" },
      gatewayTokenHash: "b".repeat(64),
    },
  };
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

  it("rejects an unlabelled Project-shaped object instead of treating it as legacy", () => {
    const value = computer();
    delete value.metadata!.labels;
    expect(admitted(value).allowed).toBe(false);
  });

  it("lets Project reconciliation change metadata and only stop Running Computers", () => {
    const oldObject = computer();
    const value = structuredClone(oldObject);
    expect(admitted(value, OPTIONS.controllerServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
    value.spec!.desiredState = "Stopped";
    expect(admitted(value, OPTIONS.controllerServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
    value.spec!.classRef = "other";
    expect(admitted(value, OPTIONS.controllerServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
    const stopped = structuredClone(oldObject);
    stopped.spec!.desiredState = "Stopped";
    const restarted = structuredClone(oldObject);
    expect(admitted(restarted, OPTIONS.controllerServiceAccount, "UPDATE", stopped).allowed).toBe(false);
  });

  it("admits the exact Running-to-Stopped transition emitted by controller idle reconciliation", () => {
    const oldObject = computer();
    oldObject.status = { phase: "Ready", lastActivityAt: "2026-01-01T00:00:00.000Z" };
    const controllerComputer = {
      ...structuredClone(oldObject),
      metadata: {
        ...oldObject.metadata,
        namespace: "mausbot",
        uid: "computer-uid",
        creationTimestamp: new Date("2026-01-01T00:00:00Z"),
        finalizers: ["mausbot.io/computer-cleanup"],
      },
    } as Computer;
    const state: ObservedState = {
      computer: controllerComputer,
      computerClass: { spec: { image: "desktop@sha256:" + "a".repeat(64) } },
      project: {
        metadata: { name: "alpha", uid: "project-uid" },
        spec: { entraGroupId: "11111111-1111-4111-8111-111111111111", storage: { size: "50Gi", storageClassName: "efs" }, persistence: { reclaimPolicy: "Retain" } },
      },
      projectPvc: {
        exists: true,
        phase: "Bound",
        accessModes: ["ReadWriteMany"],
        ownerReferences: [{ apiVersion: "mausbot.io/v1alpha1", kind: "Project", name: "alpha", uid: "project-uid", controller: true }],
      },
      peers: [],
      pod: { exists: true, ownerReferences: [{ apiVersion: "mausbot.io/v1alpha1", kind: "Computer", name: oldObject.metadata!.name!, uid: "computer-uid", controller: true }] },
      service: { exists: true, ownerReferences: [{ apiVersion: "mausbot.io/v1alpha1", kind: "Computer", name: oldObject.metadata!.name!, uid: "computer-uid", controller: true }] },
      nowMs: Date.parse("2026-01-01T01:00:00Z"),
    };
    expect(reconcile(state).actions.map(action => action.kind)).toEqual(["stop-computer", "delete-pod", "patch-status"]);
    const stopped = structuredClone(oldObject);
    stopped.spec!.desiredState = "Stopped";
    expect(admitted(stopped, OPTIONS.controllerServiceAccount, "UPDATE", oldObject)).toEqual({ uid: "request-1", allowed: true });
  });
});

describe("legacy bot Computer admission with Project admission enabled", () => {
  it("allows the existing MausBot API to create a legacy bot Computer", () => {
    expect(admitted(legacyComputer())).toEqual({ uid: "request-1", allowed: true });
  });

  it("allows legacy API start, stop and token/class updates while preserving owner and PVC", () => {
    const oldObject = legacyComputer();
    const value = structuredClone(oldObject);
    value.spec!.desiredState = "Stopped";
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
    value.spec!.desiredState = "Running";
    value.spec!.classRef = "new-fixed-legacy-class";
    value.spec!.gatewayTokenHash = "c".repeat(64);
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
  });

  it("allows computer-controller finalizer reconciliation but not spec writes", () => {
    const oldObject = legacyComputer();
    const value = structuredClone(oldObject);
    value.metadata!.finalizers = ["mausbot.io/computer-cleanup"];
    expect(admitted(value, OPTIONS.legacyControllerServiceAccount, "UPDATE", oldObject).allowed).toBe(true);
    value.spec!.desiredState = "Stopped";
    expect(admitted(value, OPTIONS.legacyControllerServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
  });

  it("still denies direct legacy creation and owner/PVC reassignment", () => {
    expect(admitted(legacyComputer(), "kubernetes-admin").allowed).toBe(false);
    const oldObject = legacyComputer();
    const value = structuredClone(oldObject);
    value.spec!.persistence!.claimName = "another-pvc";
    expect(admitted(value, OPTIONS.apiServiceAccount, "UPDATE", oldObject).allowed).toBe(false);
  });
});
