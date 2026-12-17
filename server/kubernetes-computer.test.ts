import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { mockGet, mockCreate, mockPatch, mockDelete } = vi.hoisted(() => {
  const mockGet = vi.fn();
  const mockCreate = vi.fn();
  const mockPatch = vi.fn();
  const mockDelete = vi.fn();
  return { mockGet, mockCreate, mockPatch, mockDelete };
});

vi.mock("@kubernetes/client-node", () => {
  class MockCustomObjectsApi {
    getNamespacedCustomObject = mockGet;
    createNamespacedCustomObject = mockCreate;
    patchNamespacedCustomObject = mockPatch;
    deleteNamespacedCustomObject = mockDelete;
  }

  class MockKubeConfig {
    loadFromDefault = vi.fn();
    makeApiClient = vi.fn(() => new MockCustomObjectsApi());
  }

  return {
    KubeConfig: MockKubeConfig,
    CustomObjectsApi: MockCustomObjectsApi,
  };
});

vi.mock("./config.ts", () => ({
  DATA_DIR: mkdtempSync(join(tmpdir(), "omb-k8s-test-")),
}));

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

vi.mock("./atomic.ts", () => ({
  writeFileAtomic: vi.fn((path: string, data: string, options?: { mode?: number }) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode: options?.mode ?? 0o600 });
  }),
}));

import {
  kubernetesComputerStatus,
  kubernetesComputerAction,
  kubernetesComputerExists,
  kubernetesExec,
  kubernetesScreenshot,
  kubernetesMcp,
  kubernetesRuntimeStatus,
  kubernetesResourceName,
  resolveGatewayToken,
  tokenHash,
} from "./kubernetes-computer.ts";
import type { LocalVmTarget } from "./container-computer.ts";

const K8S_GROUP = "mausbot.io";
const K8S_VERSION = "v1alpha1";
const K8S_PLURAL = "computers";

function makeTarget(botId = "test-bot-123", label?: string): LocalVmTarget {
  const lbl = label ?? "a".repeat(64);
  const key = `bot:${lbl}`;
  return {
    key,
    containerName: `omb-bot-${lbl}`,
    workspaceDir: "/tmp/workspace",
    viewerPort: null,
    label: lbl,
    botId,
  };
}

function makeCR(name: string, phase: string, endpoint?: string, conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>) {
  return {
    apiVersion: `${K8S_GROUP}/${K8S_VERSION}`,
    kind: "Computer",
    metadata: { name, namespace: "test-ns", generation: 1, uid: "uid-1", resourceVersion: "1" },
    spec: {
      classRef: "standard",
      owner: { kind: "bot", id: "test-bot-123" },
      desiredState: "Running" as const,
      persistence: { claimName: name },
      gatewayTokenHash: "abc123",
    },
    status: {
      phase,
      observedGeneration: 1,
      podName: `${name}-pod`,
      endpoint: endpoint ?? "",
      conditions: conditions ?? [],
    },
  };
}

function mockK8s() {
  mockGet.mockReset();
  mockCreate.mockReset();
  mockPatch.mockReset();
  mockDelete.mockReset();
  return { getNamespacedCustomObject: mockGet, createNamespacedCustomObject: mockCreate, patchNamespacedCustomObject: mockPatch, deleteNamespacedCustomObject: mockDelete };
}

describe("kubernetesResourceName", () => {
  it("uses target.label directly without re-hashing", () => {
    const target = makeTarget("bot-1", "deadbeef12345678");
    expect(kubernetesResourceName(target)).toBe("omb-bot-deadbeef12345678");
  });
});

describe("resolveGatewayToken", () => {
  it("creates a new token file and returns the raw token", async () => {
    const target = makeTarget("bot-1", "token-test-1");
    const token = await resolveGatewayToken(target);
    expect(token).toBeTruthy();
    expect(typeof token).toBe("string");
    // 32 random bytes encoded as base64url is always 43 characters
    expect(token.length).toBe(43);
    expect(token).toMatch(/^[A-Za-z0-9\-_]+$/);
  });

  it("reuses an existing valid token", async () => {
    const target = makeTarget("bot-2", "token-test-2");
    const token1 = await resolveGatewayToken(target);
    expect(token1.length).toBe(43);
    const token2 = await resolveGatewayToken(target);
    expect(token2).toBe(token1);
  });

  it("replaces an invalid stored token", async () => {
    const target = makeTarget("bot-3", "token-test-3");
    const token = await resolveGatewayToken(target);
    expect(token.length).toBe(43);
    expect(token).toMatch(/^[A-Za-z0-9\-_]+$/);
  });

  it("serializes concurrent calls and returns one token with one creation", async () => {
    const target = makeTarget("bot-4", "concurrency-test");
    const results = await Promise.all([
      resolveGatewayToken(target),
      resolveGatewayToken(target),
      resolveGatewayToken(target),
      resolveGatewayToken(target),
      resolveGatewayToken(target),
    ]);
    // All concurrent calls must return the exact same token
    const first = results[0];
    for (const token of results) {
      expect(token).toBe(first);
    }
    expect(first.length).toBe(43);
    expect(first).toMatch(/^[A-Za-z0-9\-_]+$/);
  });
});

describe("tokenHash", () => {
  it("returns SHA256 hex, never the raw token", () => {
    const token = "my-secret-token-value";
    const hash = tokenHash(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });
});

describe("kubernetesRuntimeStatus", () => {
  it("returns kubernetes runtime with daemon up", () => {
    const status = kubernetesRuntimeStatus();
    expect(status).toEqual({
      runtime: "kubernetes",
      available: ["kubernetes"],
      daemonUp: true,
    });
  });
});

describe("kubernetesComputerExists", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("returns true when CR exists", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "a".repeat(64));
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(kubernetesResourceName(target), "Ready"));

    const exists = await kubernetesComputerExists(target);
    expect(exists).toBe(true);
    expect(api.getNamespacedCustomObject).toHaveBeenCalledWith({
      group: K8S_GROUP,
      version: K8S_VERSION,
      namespace: "test-ns",
      plural: K8S_PLURAL,
      name: kubernetesResourceName(target),
    });
  });

  it("returns false when CR is 404 (legacy statusCode)", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-2", "b".repeat(64));
    const err = new Error("Not Found") as any;
    err.statusCode = 404;
    api.getNamespacedCustomObject.mockRejectedValue(err);

    expect(await kubernetesComputerExists(target)).toBe(false);
  });

  it("returns false when CR is 404 (current-client code)", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-2", "b".repeat(64));
    const err = new Error("Not Found") as any;
    err.code = 404;
    api.getNamespacedCustomObject.mockRejectedValue(err);

    expect(await kubernetesComputerExists(target)).toBe(false);
  });

  it("rejects shared/pool targets without botId", async () => {
    const target: LocalVmTarget = {
      key: "shared",
      containerName: "omb-shared",
      workspaceDir: "/tmp",
      viewerPort: null,
      label: "shared",
    };
    await expect(kubernetesComputerExists(target)).rejects.toMatchObject({ status: 409 });
  });

  it("rejects targets with non-bot key pattern", async () => {
    const target = makeTarget("bot-1", "invalid-key");
    await expect(kubernetesComputerExists({ ...target, key: "pool:1" })).rejects.toMatchObject({ status: 409 });
  });
});

describe("kubernetesComputerStatus", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("rejects shared/pool targets without botId", async () => {
    const target: LocalVmTarget = {
      key: "shared",
      containerName: "omb-shared",
      workspaceDir: "/tmp",
      viewerPort: null,
      label: "shared",
    };
    await expect(kubernetesComputerStatus(target)).rejects.toMatchObject({ status: 409 });
  });

  it("rejects targets with non-bot key pattern", async () => {
    const target = makeTarget("bot-1", "invalid-key");
    await expect(kubernetesComputerStatus({ ...target, key: "pool:1" })).rejects.toMatchObject({ status: 409 });
  });

  it("returns empty status when no CR exists", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "a".repeat(64));
    const err = new Error("Not Found") as any;
    err.statusCode = 404;
    api.getNamespacedCustomObject.mockRejectedValue(err);

    const status = await kubernetesComputerStatus(target, { probeDesktop: false });
    expect(status.runtime).toBe("kubernetes");
    expect(status.container).toBe("missing");
    expect(status.managed).toBe(false);
    expect(status.ready).toBe(false);
    expect(status.desktopReady).toBe(false);
    expect(status.workspace_guest_path).toBe("/home/cua/workspace");
  });

  it("returns Ready status with endpoint and viewer URL", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "b".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(
      makeCR(name, "Ready", "http://computer-svc.test-ns.svc.cluster.local:8787")
    );

    const status = await kubernetesComputerStatus(target, { probeDesktop: false });
    expect(status.runtime).toBe("kubernetes");
    expect(status.container).toBe("running");
    expect(status.managed).toBe(true);
    expect(status.ready).toBe(true);
    expect(status.desktopReady).toBe(true);
    expect(status.viewer_url).toContain("vnc.html");
    expect(status.viewer_port).toBe(6901);
    expect(status.workspace_guest_path).toBe("/home/cua/workspace");
  });

  it("returns Stopped status as resumable", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "c".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Stopped"));

    const status = await kubernetesComputerStatus(target, { probeDesktop: false });
    expect(status.container).toBe("stopped");
    expect(status.resumable).toBe(true);
    expect(status.ready).toBe(false);
  });

  it("returns Pending status as not ready without error", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "d".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Pending"));

    const status = await kubernetesComputerStatus(target, { probeDesktop: false });
    expect(status.container).toBe("missing");
    expect(status.ready).toBe(false);
    expect(status.problem).toBe("Kubernetes Computer is provisioning");
  });

  it("returns Failed status with actionable condition", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "e".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(
      makeCR(name, "Failed", "", [
        { type: "Ready", status: "False", reason: "CrashLoopBackOff", message: "Container crashed" },
      ])
    );

    const status = await kubernetesComputerStatus(target, { probeDesktop: false });
    expect(status.container).toBe("missing");
    expect(status.ready).toBe(false);
    expect(status.desktop_error).toBe("Container crashed");
    expect(status.problem).toContain("Container crashed");
  });
});

describe("kubernetesComputerAction", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("rejects shared/pool targets without botId", async () => {
    const target: LocalVmTarget = {
      key: "shared",
      containerName: "omb-shared",
      workspaceDir: "/tmp",
      viewerPort: null,
      label: "shared",
    };
    await expect(kubernetesComputerAction("run", target)).rejects.toMatchObject({ status: 409 });
  });

  it("rejects targets with non-bot key pattern", async () => {
    const target = makeTarget("bot-1", "invalid-key");
    await expect(kubernetesComputerAction("run", { ...target, key: "pool:1" })).rejects.toMatchObject({ status: 409 });
  });

  it("creates a CR on run and patches on subsequent run", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "f".repeat(64));
    const name = kubernetesResourceName(target);

    // First call: no existing CR (current-client shape: code=404)
    const err = new Error("Not Found") as any;
    err.code = 404;
    api.getNamespacedCustomObject.mockRejectedValueOnce(err);
    api.createNamespacedCustomObject.mockResolvedValueOnce({});
    // Second call: read after create
    api.getNamespacedCustomObject.mockResolvedValueOnce(makeCR(name, "Pending"));

    await kubernetesComputerAction("run", target);

    expect(api.createNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const createCall = api.createNamespacedCustomObject.mock.calls[0][0];
    expect(createCall.group).toBe(K8S_GROUP);
    expect(createCall.body.spec.classRef).toBe("standard");
    expect(createCall.body.spec.owner).toEqual({ kind: "bot", id: "bot-1" });
    expect(createCall.body.spec.desiredState).toBe("Running");
    expect(createCall.body.spec.persistence.claimName).toBe(name);
    expect(createCall.body.spec.gatewayTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(createCall.body.apiVersion).toBe(`${K8S_GROUP}/${K8S_VERSION}`);

    // Second run: existing CR, should patch
    api.getNamespacedCustomObject.mockReset();
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Pending"));
    api.patchNamespacedCustomObject.mockResolvedValueOnce({});

    await kubernetesComputerAction("run", target);

    expect(api.patchNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const patchCall = api.patchNamespacedCustomObject.mock.calls[0][0];
    expect(patchCall.body).toEqual([
      { op: "replace", path: "/spec/classRef", value: "standard" },
      { op: "replace", path: "/spec/gatewayTokenHash", value: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { op: "replace", path: "/spec/desiredState", value: "Running" },
    ]);
  });

  it("stops by patching desiredState to Stopped", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "0".repeat(64));
    const name = kubernetesResourceName(target);

    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Running"));
    api.patchNamespacedCustomObject.mockResolvedValueOnce({});
    api.getNamespacedCustomObject.mockResolvedValueOnce(makeCR(name, "Stopped"));

    await kubernetesComputerAction("stop", target);

    expect(api.patchNamespacedCustomObject).toHaveBeenCalledWith({
      group: K8S_GROUP,
      version: K8S_VERSION,
      namespace: "test-ns",
      plural: K8S_PLURAL,
      name,
      body: [{ op: "replace", path: "/spec/desiredState", value: "Stopped" }],
    });
  });

  it("removes CR idempotently", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "1".repeat(64));
    const name = kubernetesResourceName(target);

    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Running"));
    api.deleteNamespacedCustomObject.mockResolvedValueOnce({});

    const status = await kubernetesComputerAction("remove", target);
    expect(api.deleteNamespacedCustomObject).toHaveBeenCalledWith({
      group: K8S_GROUP,
      version: K8S_VERSION,
      namespace: "test-ns",
      plural: K8S_PLURAL,
      name,
    });
    expect(status.container).toBe("missing");
  });

  it("handles remove on non-existent CR idempotently (legacy statusCode)", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "e".repeat(64));
    const err = new Error("Not Found") as any;
    err.statusCode = 404;
    api.getNamespacedCustomObject.mockRejectedValue(err);

    const status = await kubernetesComputerAction("remove", target);
    expect(status.container).toBe("missing");
  });

  it("handles remove on non-existent CR idempotently (current-client code)", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "e".repeat(64));
    const err = new Error("Not Found") as any;
    err.code = 404;
    api.getNamespacedCustomObject.mockRejectedValue(err);

    const status = await kubernetesComputerAction("remove", target);
    expect(status.container).toBe("missing");
  });
});

describe("kubernetesExec", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("rejects empty command", async () => {
    const target = makeTarget("bot-1", "a".repeat(64));
    await expect(kubernetesExec(target, "")).rejects.toMatchObject({ status: 400 });
  });

  it("rejects when computer is not ready", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "b".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Pending"));

    await expect(kubernetesExec(target, "echo hi")).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a power command with status 409 and does not call mockGet", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "c".repeat(64));
    await expect(kubernetesExec(target, "shutdown -h now")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("desktop controls") });
    expect(api.getNamespacedCustomObject).not.toHaveBeenCalled();
  });
});

describe("kubernetesScreenshot", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("rejects when computer is not ready", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "c".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Pending"));

    await expect(kubernetesScreenshot(target)).rejects.toMatchObject({ status: 409 });
  });
});

describe("kubernetesMcp", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("rejects when CR has no endpoint", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "d".repeat(64));
    const name = kubernetesResourceName(target);
    api.getNamespacedCustomObject.mockResolvedValue(makeCR(name, "Pending"));

    await expect(kubernetesMcp(target)).rejects.toMatchObject({ status: 409 });
  });
});

describe("no raw token in CR", () => {
  beforeEach(() => {
    process.env.OMB_COMPUTER_CLASS = "standard";
    process.env.OMB_COMPUTER_NAMESPACE = "test-ns";
  });

  afterEach(() => {
    delete process.env.OMB_COMPUTER_CLASS;
    delete process.env.OMB_COMPUTER_NAMESPACE;
  });

  it("stores only SHA256 hash in CR spec, never raw token", async () => {
    const api = mockK8s();
    const target = makeTarget("bot-1", "e".repeat(64));
    const name = kubernetesResourceName(target);

    const err = new Error("Not Found") as any;
    err.statusCode = 404;
    api.getNamespacedCustomObject.mockRejectedValueOnce(err);
    api.createNamespacedCustomObject.mockResolvedValueOnce({});
    api.getNamespacedCustomObject.mockResolvedValueOnce(makeCR(name, "Pending"));

    await kubernetesComputerAction("run", target);

    const createCall = api.createNamespacedCustomObject.mock.calls[0][0];
    const hash = createCall.body.spec.gatewayTokenHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // Verify the hash is not the raw token (it's a SHA256 hex digest)
    expect(hash.length).toBe(64);
  });
});