import { describe, expect, it, vi, afterEach } from "vitest";

const {
  mockContainerStatus,
  mockContainerAction,
  mockContainerExists,
  mockContainerFrame,
  mockContainerScreenshot,
  mockContainerExec,
  mockContainerRuntimeStatus,
  mockContainerMcp,
  mockK8sStatus,
  mockK8sAction,
  mockK8sExists,
  mockK8sExec,
  mockK8sScreenshot,
  mockK8sRuntimeStatus,
  mockK8sMcp,
} = vi.hoisted(() => ({
  mockContainerStatus: vi.fn(),
  mockContainerAction: vi.fn(),
  mockContainerExists: vi.fn(),
  mockContainerFrame: vi.fn(),
  mockContainerScreenshot: vi.fn(),
  mockContainerExec: vi.fn(),
  mockContainerRuntimeStatus: vi.fn(),
  mockContainerMcp: vi.fn(),
  mockK8sStatus: vi.fn(),
  mockK8sAction: vi.fn(),
  mockK8sExists: vi.fn(),
  mockK8sExec: vi.fn(),
  mockK8sScreenshot: vi.fn(),
  mockK8sRuntimeStatus: vi.fn(),
  mockK8sMcp: vi.fn(),
}));

vi.mock("./container-computer.ts", () => ({
  containerComputerStatus: mockContainerStatus,
  containerComputerAction: mockContainerAction,
  containerComputerExists: mockContainerExists,
  containerComputerFrame: mockContainerFrame,
  containerComputerScreenshot: mockContainerScreenshot,
  containerExec: mockContainerExec,
  containerRuntimeStatus: mockContainerRuntimeStatus,
  containerComputerMcp: mockContainerMcp,
}));

vi.mock("./kubernetes-computer.ts", () => ({
  kubernetesComputerStatus: mockK8sStatus,
  kubernetesComputerAction: mockK8sAction,
  kubernetesComputerExists: mockK8sExists,
  kubernetesExec: mockK8sExec,
  kubernetesScreenshot: mockK8sScreenshot,
  kubernetesRuntimeStatus: mockK8sRuntimeStatus,
  kubernetesMcp: mockK8sMcp,
}));

import {
  containerRuntimeStatus,
  containerComputerStatus,
  containerComputerAction,
  containerComputerExists,
  containerComputerFrame,
  containerComputerScreenshot,
  containerExec,
  containerComputerMcp,
} from "./local-vm-provider.ts";

const TARGET = { key: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", containerName: "omb-test", workspaceDir: "/tmp", viewerPort: null, label: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", botId: "test-bot" };

describe("provider selection", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("defaults to docker when OMB_COMPUTER_PROVIDER is unset", async () => {
    mockContainerRuntimeStatus.mockResolvedValue({ runtime: "docker", available: ["docker"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(mockContainerRuntimeStatus).toHaveBeenCalled();
    expect(result.runtime).toBe("docker");
  });

  it("defaults to docker when OMB_COMPUTER_PROVIDER is empty", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "";
    mockContainerRuntimeStatus.mockResolvedValue({ runtime: "podman", available: ["podman"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(mockContainerRuntimeStatus).toHaveBeenCalled();
    expect(result.runtime).toBe("podman");
  });

  it("selects kubernetes when OMB_COMPUTER_PROVIDER=kubernetes", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sRuntimeStatus.mockReturnValue({ runtime: "kubernetes", available: ["kubernetes"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(mockK8sRuntimeStatus).toHaveBeenCalled();
    expect(result.runtime).toBe("kubernetes");
  });

  it("fails visibly for unknown non-empty provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "podman-remote";
    await expect(containerRuntimeStatus()).rejects.toMatchObject({ status: 500 });
  });

  it("is case-insensitive for kubernetes", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "Kubernetes";
    mockK8sRuntimeStatus.mockReturnValue({ runtime: "kubernetes", available: ["kubernetes"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(result.runtime).toBe("kubernetes");
  });
});

describe("containerRuntimeStatus dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesRuntimeStatus for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sRuntimeStatus.mockReturnValue({ runtime: "kubernetes", available: ["kubernetes"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(result).toEqual({ runtime: "kubernetes", available: ["kubernetes"], daemonUp: true });
  });

  it("delegates to containerRuntimeStatus for docker provider", async () => {
    mockContainerRuntimeStatus.mockResolvedValue({ runtime: "docker", available: ["docker"], daemonUp: true });
    const result = await containerRuntimeStatus();
    expect(result).toEqual({ runtime: "docker", available: ["docker"], daemonUp: true });
  });
});

describe("containerComputerStatus dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesComputerStatus for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sStatus.mockResolvedValue({ runtime: "kubernetes", container: "running", ready: true });
    const result = await containerComputerStatus(undefined, undefined, TARGET);
    expect(mockK8sStatus).toHaveBeenCalledWith(TARGET, undefined);
    expect(result.runtime).toBe("kubernetes");
  });

  it("delegates to containerComputerStatus for docker provider", async () => {
    mockContainerStatus.mockResolvedValue({ runtime: "docker", container: "running", ready: true });
    const result = await containerComputerStatus(undefined, undefined, TARGET);
    expect(mockContainerStatus).toHaveBeenCalled();
    expect(result.runtime).toBe("docker");
  });
});

describe("containerComputerAction dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesComputerAction for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sAction.mockResolvedValue({ runtime: "kubernetes", container: "running" });
    await containerComputerAction("run", undefined, undefined, TARGET);
    expect(mockK8sAction).toHaveBeenCalledWith("run", TARGET);
  });

  it("throws 409 for pull action on kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    await expect(containerComputerAction("pull", undefined, undefined, TARGET)).rejects.toMatchObject({ status: 409 });
  });

  it("delegates to containerComputerAction for docker provider", async () => {
    mockContainerAction.mockResolvedValue({ runtime: "docker", container: "running" });
    await containerComputerAction("run", undefined, undefined, TARGET);
    expect(mockContainerAction).toHaveBeenCalled();
  });
});

describe("containerComputerExists dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesComputerExists for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sExists.mockResolvedValue(true);
    const result = await containerComputerExists("kubernetes", TARGET);
    expect(mockK8sExists).toHaveBeenCalledWith(TARGET);
    expect(result).toBe(true);
  });

  it("delegates to containerComputerExists for docker provider", async () => {
    mockContainerExists.mockResolvedValue(true);
    const result = await containerComputerExists("docker", TARGET);
    expect(mockContainerExists).toHaveBeenCalled();
    expect(result).toBe(true);
  });
});

describe("containerExec dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesExec for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sExec.mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
    const result = await containerExec(TARGET, "echo hi");
    expect(mockK8sExec).toHaveBeenCalledWith(TARGET, "echo hi", { timeoutSeconds: undefined });
    expect(result.exitCode).toBe(0);
  });

  it("delegates to containerExec for docker provider", async () => {
    mockContainerExec.mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
    const result = await containerExec(TARGET, "echo hi");
    expect(mockContainerExec).toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
  });
});

describe("containerComputerScreenshot dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesScreenshot for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sScreenshot.mockResolvedValue("data:image/png;base64,abc");
    const result = await containerComputerScreenshot(undefined, undefined, TARGET);
    expect(mockK8sScreenshot).toHaveBeenCalledWith(TARGET);
    expect(result).toBe("data:image/png;base64,abc");
  });

  it("delegates to containerComputerScreenshot for docker provider", async () => {
    mockContainerScreenshot.mockResolvedValue("data:image/png;base64,def");
    const result = await containerComputerScreenshot(undefined, undefined, TARGET);
    expect(mockContainerScreenshot).toHaveBeenCalled();
    expect(result).toBe("data:image/png;base64,def");
  });
});

describe("containerComputerFrame dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesScreenshot for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sScreenshot.mockResolvedValue("data:image/png;base64,abc123");
    const result = await containerComputerFrame(undefined, undefined, TARGET);
    expect(mockK8sScreenshot).toHaveBeenCalledWith(TARGET);
    expect(result.png).toBe("abc123");
    expect(result.format).toBe("png");
  });

  it("delegates to containerComputerFrame for docker provider", async () => {
    mockContainerFrame.mockResolvedValue({ png: "def456", format: "jpeg" });
    const result = await containerComputerFrame(undefined, undefined, TARGET);
    expect(mockContainerFrame).toHaveBeenCalled();
    expect(result.png).toBe("def456");
  });
});

describe("containerComputerMcp dispatch", () => {
  afterEach(() => {
    delete process.env.OMB_COMPUTER_PROVIDER;
  });

  it("delegates to kubernetesMcp for kubernetes provider", async () => {
    process.env.OMB_COMPUTER_PROVIDER = "kubernetes";
    mockK8sMcp.mockResolvedValue({ command: "node", args: ["mcp"], env: { FOO: "bar" } });
    const result = await containerComputerMcp("kubernetes", undefined, TARGET);
    expect(mockK8sMcp).toHaveBeenCalledWith(TARGET);
    expect(result.command).toBe("node");
  });

  it("delegates to containerComputerMcp for docker provider", async () => {
    mockContainerMcp.mockReturnValue({ command: "node", args: ["mcp"], env: {} });
    const result = await containerComputerMcp("docker", undefined, TARGET);
    expect(mockContainerMcp).toHaveBeenCalled();
    expect(result.command).toBe("node");
  });
});

describe("no host-CUA surface", () => {
  it("does not export REQUIRED_LINUX_TOOLS", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).REQUIRED_LINUX_TOOLS).toBeUndefined();
  });

  it("does not export DRIVER_FILE_IDENTITY_KEYS", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).DRIVER_FILE_IDENTITY_KEYS).toBeUndefined();
  });

  it("does not export gatedLocalComputer", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).gatedLocalComputer).toBeUndefined();
  });

  it("does not export decodeCuaConnection", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).decodeCuaConnection).toBeUndefined();
  });

  it("does not export readCuaConnection", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).readCuaConnection).toBeUndefined();
  });

  it("does not export cuaUnavailableReason", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).cuaUnavailableReason).toBeUndefined();
  });

  it("does not export validateLinuxRuntimeEndpoints", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).validateLinuxRuntimeEndpoints).toBeUndefined();
  });

  it("does not export validateLinuxDescriptorRuntime", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).validateLinuxDescriptorRuntime).toBeUndefined();
  });

  it("does not export withHostFiles", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).withHostFiles).toBeUndefined();
  });

  it("does not export decodeLinuxDescriptor", () => {
    const mod = require("./local-vm-provider.ts");
    expect((mod as Record<string, unknown>).decodeLinuxDescriptor).toBeUndefined();
  });
});