import { describe, expect, it, vi } from "vitest";

import { createDrainOnStop, createServeChildStopper, drainOnStopEnabled, DRAINING_REFUSAL } from "./drain-on-stop.ts";

describe("drainOnStopEnabled", () => {
  it("is off by default and enables only for OMB_DRAIN_ON_STOP=1", () => {
    expect(drainOnStopEnabled({})).toBe(false);
    expect(drainOnStopEnabled({ OMB_DRAIN_ON_STOP: "" })).toBe(false);
    expect(drainOnStopEnabled({ OMB_DRAIN_ON_STOP: "0" })).toBe(false);
    expect(drainOnStopEnabled({ OMB_DRAIN_ON_STOP: "true" })).toBe(false);
    expect(drainOnStopEnabled({ OMB_DRAIN_ON_STOP: "1" })).toBe(true);
    expect(drainOnStopEnabled({ OMB_DRAIN_ON_STOP: " 1 " })).toBe(true);
  });
});

describe("createDrainOnStop", () => {
  it("stops immediately when no turns are active and blocks new intake", async () => {
    const logs: string[] = [];
    const onDrainStart = vi.fn();
    const drain = createDrainOnStop({ active: () => [], onDrainStart, log: (line) => logs.push(line) });

    expect(drain.draining()).toBe(false);
    expect(drain.refusal()).toBeNull();
    expect(() => drain.assertTurns()).not.toThrow();

    await drain.handle.wait();

    expect(drain.draining()).toBe(true);
    expect(drain.refusal()).toBe(DRAINING_REFUSAL);
    expect(() => drain.assertTurns()).toThrow(DRAINING_REFUSAL);
    expect(onDrainStart).toHaveBeenCalledOnce();
    expect(logs).toEqual(["drain: no active turns; stopping now"]);
  });

  it("waits without a timeout until active turns drain, logging only when the active set changes", async () => {
    vi.useFakeTimers();
    try {
      let running = ["direct:Ada (thread-1)", "room:Launch:Maus (thread-2)"];
      const logs: string[] = [];
      const drain = createDrainOnStop({
        active: () => running,
        pollMs: 250,
        log: (line) => logs.push(line),
      });

      let done = false;
      const waiting = drain.handle.wait().then(() => { done = true; });
      expect(drain.draining()).toBe(true);
      expect(logs).toEqual(["drain: waiting on 2 turn(s): direct:Ada (thread-1), room:Launch:Maus (thread-2)"]);

      // Waiting well past normal 8s shutdown deadline still stays open while turns run, without duplicate log noise.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(done).toBe(false);
      expect(logs).toHaveLength(1);

      running = ["room:Launch:Maus (thread-2)"];
      await vi.advanceTimersByTimeAsync(250);
      expect(done).toBe(false);
      expect(logs).toEqual([
        "drain: waiting on 2 turn(s): direct:Ada (thread-1), room:Launch:Maus (thread-2)",
        "drain: waiting on 1 turn(s): room:Launch:Maus (thread-2)",
      ]);

      running = [];
      await vi.advanceTimersByTimeAsync(250);
      await waiting;
      expect(done).toBe(true);
      expect(logs.at(-1)).toBe("drain: all active turns finished; stopping now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues shutdown if the active turn list becomes unavailable while waiting", async () => {
    vi.useFakeTimers();
    try {
      const log = vi.fn();
      const active = vi.fn((): string[] => { throw new Error("store closed"); }).mockReturnValueOnce(["direct:t1"]);
      const drain = createDrainOnStop({ active, log, pollMs: 100 });
      const waiting = drain.handle.wait();
      await vi.advanceTimersByTimeAsync(100);
      await waiting;
      expect(log).toHaveBeenCalledWith(expect.stringContaining("could not read active turns"));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces stop immediately on a second signal and logs the turns cut", async () => {
    vi.useFakeTimers();
    try {
      const logs: string[] = [];
      const drain = createDrainOnStop({
        active: () => ["direct:Ada (thread-1)"],
        pollMs: 500,
        log: (line) => logs.push(line),
      });

      let done = false;
      const waiting = drain.handle.wait().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toBe(false);

      drain.handle.force();
      await waiting;
      expect(done).toBe(true);
      expect(logs).toEqual([
        "drain: waiting on 1 turn(s): direct:Ada (thread-1)",
        "drain: forced stop; cutting 1 turn(s): direct:Ada (thread-1)",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createServeChildStopper", () => {
  it("bounds startup cancellation if the server never registers its stop handler", async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn(() => true);
      let finish!: (code: number) => void;
      const stopper = createServeChildStopper({
        child: { connected: true, send: () => true, kill },
        childExit: new Promise<number>((resolve) => { finish = resolve; }),
        isExited: () => false, isReady: () => false, drainOnStop: true,
        stopEdges: async () => {}, afterExit: () => {},
      });
      const stopping = stopper.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      finish(0);
      await stopping;
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards both stops over the Windows launcher pipe without terminating the server", async () => {
    const kill = vi.fn(() => true);
    const send = vi.fn(() => true);
    let done!: (code: number) => void;
    const stopper = createServeChildStopper({
      child: { connected: true, send, kill },
      childExit: new Promise<number>((resolve) => { done = resolve; }),
      isExited: () => false, drainOnStop: true, stopEdges: async () => {}, afterExit: () => {},
    });
    const stopping = stopper.stop();
    await Promise.resolve();
    stopper.onSignal();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith("omb:drain-stop", expect.any(Function));
    expect(kill).not.toHaveBeenCalled();
    done(0);
    await stopping;
  });

  it("keeps the 10 s SIGKILL fallback when drain-on-stop is off", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      let exited = false;
      let finishExit!: (code: number) => void;
      const childExit = new Promise<number>((resolve) => { finishExit = resolve; });
      const afterExit = vi.fn();
      const stopper = createServeChildStopper({
        child: { kill: (sig) => { signals.push(sig); return true; } },
        childExit,
        isExited: () => exited,
        drainOnStop: false,
        stopEdges: async () => {},
        afterExit,
        killTimeoutMs: 10_000,
      });

      stopper.onSignal();
      await Promise.resolve();
      expect(signals).toEqual(["SIGTERM"]);

      // A second signal does not forward another SIGTERM in default mode.
      stopper.onSignal();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);

      exited = true;
      finishExit(0);
      await stopper.stop();
      expect(afterExit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not SIGKILL after 10 s in drain mode, and forwards a second signal to force stop", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      let exited = false;
      let finishExit!: (code: number) => void;
      const childExit = new Promise<number>((resolve) => { finishExit = resolve; });
      const afterExit = vi.fn();
      const stopper = createServeChildStopper({
        child: { kill: (sig) => { signals.push(sig); return true; } },
        childExit,
        isExited: () => exited,
        drainOnStop: true,
        stopEdges: async () => {},
        afterExit,
        killTimeoutMs: 10_000,
      });

      stopper.onSignal();
      await Promise.resolve();
      expect(signals).toEqual(["SIGTERM"]);

      // Even after an hour of draining, no SIGKILL is sent.
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(signals).toEqual(["SIGTERM"]);

      // Second signal forwards SIGTERM to force-stop the child, then arms SIGKILL fallback.
      stopper.onSignal();
      expect(signals).toEqual(["SIGTERM", "SIGTERM"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signals).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);

      exited = true;
      finishExit(0);
      await stopper.stop();
      expect(afterExit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards a forced stop even if the second signal arrives while edges are still stopping", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      let exited = false;
      let releaseEdges!: () => void;
      let finishExit!: (code: number) => void;
      const stopper = createServeChildStopper({
        child: { kill: (sig) => { signals.push(sig); return true; } },
        childExit: new Promise<number>((resolve) => { finishExit = resolve; }),
        isExited: () => exited,
        drainOnStop: true,
        stopEdges: () => new Promise<void>((resolve) => { releaseEdges = resolve; }),
        afterExit: () => {},
        killTimeoutMs: 5_000,
      });

      stopper.onSignal();
      stopper.onSignal();
      expect(signals).toEqual([]);

      releaseEdges();
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toEqual(["SIGTERM", "SIGTERM"]);

      exited = true;
      finishExit(0);
      await stopper.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
