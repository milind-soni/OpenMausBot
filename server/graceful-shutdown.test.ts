import { describe, expect, it, vi } from "vitest";

import { createGracefulShutdown } from "./graceful-shutdown.ts";

describe("createGracefulShutdown", () => {
  it("waits for capability and provider cleanup and only starts once", async () => {
    let finishCapabilities!: () => void;
    let finishProviders!: () => void;
    const capabilities = new Promise<void>((resolve) => { finishCapabilities = resolve; });
    const providers = new Promise<void>((resolve) => { finishProviders = resolve; });
    const capabilityCleanup = vi.fn(() => capabilities);
    const providerCleanup = vi.fn(() => providers);
    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      cleanup: [capabilityCleanup, providerCleanup],
      exit,
      timeoutMs: 60_000,
    });

    shutdown();
    shutdown();
    await Promise.resolve();
    expect(capabilityCleanup).toHaveBeenCalledOnce();
    expect(providerCleanup).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();

    finishCapabilities();
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();
    finishProviders();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("uses the deadline when cleanup is wedged", async () => {
    vi.useFakeTimers();
    try {
      const exit = vi.fn();
      const shutdown = createGracefulShutdown({
        cleanup: [() => new Promise<void>(() => {})],
        exit,
        timeoutMs: 50,
      });
      shutdown();
      await vi.advanceTimersByTimeAsync(49);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for drain before running cleanup and its 8 s deadline, and forces drain on a second call", async () => {
    vi.useFakeTimers();
    try {
      let finishDrain!: () => void;
      const force = vi.fn(() => finishDrain());
      const cleanup = vi.fn(() => Promise.resolve());
      const exit = vi.fn();
      const shutdown = createGracefulShutdown({
        drain: { wait: () => new Promise<void>((resolve) => { finishDrain = resolve; }), force },
        cleanup: [cleanup],
        exit,
        timeoutMs: 50,
      });

      shutdown();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cleanup).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();

      // Second call during draining forces drain to settle immediately, then runs cleanup and exits.
      shutdown();
      expect(force).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    } finally {
      vi.useRealTimers();
    }
  });
});
