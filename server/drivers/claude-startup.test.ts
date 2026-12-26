import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turnLaunches } from "./claude-startup.ts";

describe("turnLaunches", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("holds a message until the thread's newest launch is over, and at most for its limit", async () => {
    const launches = turnLaunches(1_000);
    let fail!: (error: Error) => void;
    const first = launches.track("t", new Promise<void>((_, reject) => { fail = reject; }));
    void launches.track("t", new Promise<void>(() => {}));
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
});
