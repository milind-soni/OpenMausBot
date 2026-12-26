import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turnLaunches } from "./claude-startup.ts";

describe("turnLaunches", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("holds a message until the thread's newest launch is over, and at most for its limit", async () => {
    const launches = turnLaunches(() => {}, 1_000);
    let fail!: (error: Error) => void;
    const first = launches.track("t", new Promise((_, reject) => { fail = reject; }));
    void launches.track("t", new Promise(() => {}));
    fail(new Error("no process"));
    await expect(first).rejects.toThrow("no process");

    await expect(launches.settled("another thread")).resolves.toBe(true);
    const settled = vi.fn();
    void launches.settled("t").then(settled);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("ends a turn stopped during its launch once its caller has the turn's id, and no message goes into it until then", async () => {
    const order: string[] = [];
    const launches = turnLaunches((threadId, turnId) => { order.push(`stopped ${turnId} in ${threadId}`); });
    let start!: (turn: { turnId: string }) => void;
    const started = launches.track("t", new Promise((resolve) => { start = resolve; }));
    void (async () => order.push(`caller has ${(await started).turnId}`))();
    launches.stop("t");
    start({ turnId: "turn-1" });
    await started;
    await expect(launches.settled("t")).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["caller has turn-1", "stopped turn-1 in t"]);

    await launches.track("t", Promise.resolve({ turnId: "turn-2" }));
    await expect(launches.settled("t")).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toHaveLength(2);
  });
});
