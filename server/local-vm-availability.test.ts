import { describe, expect, it, vi } from "vitest";

import type { ContainerComputerStatus } from "./container-computer.ts";
import { createLocalVmAvailability, waitForLocalVmDesktop } from "./local-vm-availability.ts";

it("bounds the Local VM readiness wait and preserves the probe's failure reason", async () => {
  const status = {
    image: true, imageMatches: true, managed: true, container: "running",
    network: "loopback", security: "hardened", persistence: "durable",
    ready: false, problem: "Cua Driver is starting",
  } as ContainerComputerStatus;
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async () => status);
    const result = waitForLocalVmDesktop(status, probe, () => true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await result).toMatchObject({ ready: false, problem: "Timed out waiting for the Local VM desktop. Cua Driver is starting" });
    expect(probe).toHaveBeenCalledTimes(44);

    let current = true;
    probe.mockClear();
    const cancelled = waitForLocalVmDesktop(status, probe, () => current);
    current = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await cancelled).toBe(status);
    expect(probe).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("polls Kubernetes Pending until the status transitions to Ready", async () => {
  const pending = {
    image: true, imageMatches: true, managed: true, container: "missing",
    network: "cluster", security: "hardened", persistence: "durable",
    runtime: "kubernetes", ready: false, problem: "Kubernetes Computer is provisioning",
  } as ContainerComputerStatus;
  vi.useFakeTimers();
  try {
    let step = 0;
    const probe = vi.fn(async () => {
      step += 1;
      if (step >= 3) return { ...pending, container: "running" as const, ready: true, problem: null };
      return pending;
    });
    const result = waitForLocalVmDesktop(pending, probe, () => true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await result).toMatchObject({ ready: true, problem: null });
    expect(probe).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("times out when Kubernetes Pending never transitions to Ready", async () => {
  const pending = {
    image: true, imageMatches: true, managed: true, container: "missing",
    network: "cluster", security: "hardened", persistence: "durable",
    runtime: "kubernetes", ready: false, problem: "Kubernetes Computer is provisioning",
  } as ContainerComputerStatus;
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async () => pending);
    const result = waitForLocalVmDesktop(pending, probe, () => true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await result).toMatchObject({
      ready: false,
      problem: "Timed out waiting for the Local VM desktop. Kubernetes Computer is provisioning",
    });
    expect(probe).toHaveBeenCalledTimes(44);
  } finally {
    vi.useRealTimers();
  }
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("whether this server can give a bot a Local VM", () => {
  it("says no when the host has no container runtime to run one", async () => {
    const availability = createLocalVmAvailability(async () => ({ available: [] }));
    expect(availability.available()).toBe(true);
    await flush();
    expect(availability.available()).toBe(false);
  });

  it("says yes when the runtime is installed but its daemon is down, since a turn starts it", async () => {
    const availability = createLocalVmAvailability(async () => ({ available: ["podman"], daemonUp: false }));
    await flush();
    expect(availability.available()).toBe(true);
  });

  it("reads it again at most once a minute while the answer is no, so a runtime installed later shows up", async () => {
    let clock = 0;
    let runtimes: string[] = [];
    let probes = 0;
    const availability = createLocalVmAvailability(async () => { probes += 1; return { available: runtimes }; }, () => clock);
    await flush();
    expect(availability.available()).toBe(false);
    runtimes = ["docker"];
    clock = 59_999;
    expect(availability.available()).toBe(false);
    expect(probes).toBe(1);
    clock = 60_000;
    availability.available();
    await flush();
    expect(probes).toBe(2);
    expect(availability.available()).toBe(true);
  });

  it("says yes when a runtime is installed and its daemon answers", async () => {
    const availability = createLocalVmAvailability(async () => ({ available: ["docker"], daemonUp: true }));
    await flush();
    expect(availability.available()).toBe(true);
  });

  it("keeps the tool listed when the probe fails", async () => {
    const availability = createLocalVmAvailability(async () => { throw new Error("no runtime"); });
    await flush();
    expect(availability.available()).toBe(true);
  });

  it("keeps the tool listed when the probe answers without a runtime list", async () => {
    const availability = createLocalVmAvailability(async () => ({ daemonUp: true }));
    await flush();
    expect(availability.available()).toBe(true);
  });

  it("starts its first read at once, so the first turn already lists the tools every later turn lists", async () => {
    let probes = 0;
    const availability = createLocalVmAvailability(async () => { probes += 1; return { available: [] }; });
    expect(probes).toBe(1);
    await flush();
    const turns = [availability.available(), availability.available()];
    expect(turns).toEqual([false, false]);
  });
});
