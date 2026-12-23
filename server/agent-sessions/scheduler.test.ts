import { describe, expect, it } from "vitest";

import {
  AgentSessionScheduler,
  DEFAULT_ACTIVE_INTERVAL_MS,
  DEFAULT_DRAIN_DELAY_MS,
  DEFAULT_IDLE_AFTER_MS,
  DEFAULT_IDLE_INTERVAL_MS,
  DEFAULT_PASS_DEADLINE_MS,
  DEFAULT_RECENT_PER_AGENT,
  DEFAULT_STARTUP_DELAY_MS,
  type AgentSessionIndexTarget,
} from "./scheduler.ts";
import type { AgentSessionSearchSync, AgentSessionSearchSyncOptions } from "./search-index.ts";
import type { AgentSessionAgent } from "./types.ts";

interface ScheduledTask {
  id: number;
  delayMs: number;
  dueAt: number;
  canceled: boolean;
  callback: () => void;
}

function createFakeClock(startMs = 1_000_000) {
  let currentMs = startMs;
  let nextId = 1;
  const tasks: ScheduledTask[] = [];

  const activeTasks = () => tasks.filter((task) => !task.canceled);

  const scheduleTimer = (callback: () => void, delayMs: number): (() => void) => {
    const task: ScheduledTask = {
      id: nextId++,
      delayMs,
      dueAt: currentMs + delayMs,
      canceled: false,
      callback,
    };
    tasks.push(task);
    return () => { task.canceled = true; };
  };

  const flushMicrotasks = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  };

  const fireNext = async (): Promise<ScheduledTask | null> => {
    const pending = activeTasks().sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
    const next = pending[0];
    if (!next) return null;
    currentMs = Math.max(currentMs, next.dueAt);
    next.canceled = true;
    next.callback();
    await flushMicrotasks();
    return next;
  };

  return {
    now: () => currentMs,
    advance: (ms: number) => { currentMs += ms; },
    scheduleTimer,
    activeTasks,
    fireNext,
    flushMicrotasks,
  };
}

describe("AgentSessionScheduler", () => {
  it("runs a startup full sweep, shrinks memory when idle, and backs off to the idle interval", async () => {
    const clock = createFakeClock();
    const calls: Array<{ agent: AgentSessionAgent; home: string; options: AgentSessionSearchSyncOptions }> = [];
    let shrinks = 0;
    const targets: AgentSessionIndexTarget[] = [
      { agent: "claude", home: "/tmp/claude" },
      { agent: "claude", home: "/tmp/claude" },
      { agent: "codex", home: "/tmp/codex" },
    ];

    const scheduler = new AgentSessionScheduler({
      targets: () => targets,
      sync: async (agent, home, options): Promise<AgentSessionSearchSync> => {
        calls.push({ agent, home, options });
        return { indexed: 0, unchanged: 1, removed: 0 };
      },
      shrinkMemory: () => { shrinks += 1; },
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
    });

    scheduler.start();
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_STARTUP_DELAY_MS]);

    await clock.fireNext();
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => [call.agent, call.home])).toEqual([
      ["claude", "/tmp/claude"],
      ["codex", "/tmp/codex"],
    ]);
    expect(calls[0]?.options.recentLimit).toBeUndefined();
    expect(calls[0]?.options.deadlineMs).toBe(DEFAULT_PASS_DEADLINE_MS);
    expect(shrinks).toBe(1);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_IDLE_INTERVAL_MS]);

    scheduler.close();
  });

  it("uses active recent-N passes, runs a full sweep every N cycles, transitions to idle, and wakes immediately on activity", async () => {
    const clock = createFakeClock();
    const calls: Array<AgentSessionSearchSyncOptions> = [];
    let shrinks = 0;

    const scheduler = new AgentSessionScheduler({
      targets: () => [{ agent: "claude", home: "/tmp/claude" }],
      sync: async (_agent, _home, options) => {
        calls.push(options);
        return { indexed: 0, unchanged: 1, removed: 0 };
      },
      shrinkMemory: () => { shrinks += 1; },
      fullSweepEveryCycles: 2,
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
    });

    scheduler.start();
    scheduler.noteActivity();
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_STARTUP_DELAY_MS]);

    // Pass 1: startup full sweep while active (keeps page cache warm, arms 20s).
    await clock.fireNext();
    expect(calls.at(-1)?.recentLimit).toBeUndefined();
    expect(shrinks).toBe(0);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_ACTIVE_INTERVAL_MS]);

    // Pass 2 & Pass 3: active recent-12 passes (cyclesSinceSweep reaches 2 -> schedules sweep).
    await clock.fireNext();
    expect(calls.at(-1)?.recentLimit).toBe(DEFAULT_RECENT_PER_AGENT);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_ACTIVE_INTERVAL_MS]);

    await clock.fireNext();
    expect(calls.at(-1)?.recentLimit).toBe(DEFAULT_RECENT_PER_AGENT);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_ACTIVE_INTERVAL_MS]);

    // Pass 4: periodic full sweep.
    await clock.fireNext();
    expect(calls.at(-1)?.recentLimit).toBeUndefined();
    expect(shrinks).toBe(0);

    // Advance past idle threshold without new activity -> next pass enters idle + shrinks memory.
    clock.advance(DEFAULT_IDLE_AFTER_MS);
    await clock.fireNext();
    expect(shrinks).toBe(1);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_IDLE_INTERVAL_MS]);

    // User reopens dialog -> wakes 10-minute idle timer back onto 20s active cadence.
    scheduler.noteActivity();
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_ACTIVE_INTERVAL_MS]);

    scheduler.close();
  });

  it("drains incomplete backlogs cooperatively at drainDelayMs and respects passDeadlineMs across multiple targets", async () => {
    const clock = createFakeClock();
    const calls: Array<{ agent: AgentSessionAgent; recentLimit: number | undefined }> = [];
    let attempt = 0;

    const scheduler = new AgentSessionScheduler({
      targets: () => [
        { agent: "claude", home: "/tmp/claude" },
        { agent: "codex", home: "/tmp/codex" },
      ],
      sync: async (agent, _home, options) => {
        attempt += 1;
        calls.push({ agent, recentLimit: options.recentLimit });
        if (attempt === 1) {
          // First target consumes the entire pass budget -> second target waits for drain pass.
          clock.advance(DEFAULT_PASS_DEADLINE_MS + 100);
          return { indexed: 5, unchanged: 0, removed: 0, incomplete: true };
        }
        return { indexed: 1, unchanged: 0, removed: 0 };
      },
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
    });

    scheduler.start();
    scheduler.noteActivity();

    // Pass 1 stops after target 1 exhausted budget and arms drainDelayMs.
    await clock.fireNext();
    expect(calls).toEqual([{ agent: "claude", recentLimit: undefined }]);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_DRAIN_DELAY_MS]);

    // Pass 2 rotates to codex first, then drains claude and resumes active cadence.
    await clock.fireNext();
    expect(calls).toEqual([
      { agent: "claude", recentLimit: undefined },
      { agent: "codex", recentLimit: undefined },
      { agent: "claude", recentLimit: undefined },
    ]);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_ACTIVE_INTERVAL_MS]);

    scheduler.close();
  });

  it("isolates per-target failures and aborts in-flight syncs cleanly on close()", async () => {
    const clock = createFakeClock();
    const seen: AgentSessionAgent[] = [];
    let capturedSignal: AbortSignal | undefined;
    let releaseSecondPass: () => void = () => {};
    let pass = 0;

    const scheduler = new AgentSessionScheduler({
      targets: () => [
        { agent: "claude", home: "/tmp/claude" },
        { agent: "codex", home: "/tmp/codex" },
      ],
      sync: async (agent, _home, options) => {
        seen.push(agent);
        if (pass === 0 && agent === "claude") throw new Error("transient disk error");
        if (pass === 1) {
          capturedSignal = options.signal;
          await new Promise<void>((resolve) => { releaseSecondPass = resolve; });
        }
        return { indexed: 0, unchanged: 1, removed: 0 };
      },
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
    });

    scheduler.start();
    await clock.fireNext();
    expect(seen).toEqual(["claude", "codex"]);
    expect(clock.activeTasks().map((task) => task.delayMs)).toEqual([DEFAULT_IDLE_INTERVAL_MS]);

    // Kick off a second pass and close mid-flight.
    pass = 1;
    const inFlight = scheduler.runNow();
    await clock.flushMicrotasks();
    expect(capturedSignal?.aborted).toBe(false);

    scheduler.close();
    expect(capturedSignal?.aborted).toBe(true);
    expect(clock.activeTasks()).toHaveLength(0);

    releaseSecondPass();
    await inFlight;
    expect(clock.activeTasks()).toHaveLength(0);
  });
});
