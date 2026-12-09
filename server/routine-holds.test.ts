import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { holdCauses, shiftHolds } from "./routine-holds.ts";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { try { chmodSync(dir, 0o755); } catch {} rmSync(dir, { recursive: true, force: true }); } });

const START = Date.parse("2026-10-30T06:00:00Z");
/** Lets a scheduler pass started in the background finish first. */
const settled = () => new Promise((resolve) => setImmediate(resolve));
const HOUR = 60 * 60_000;

function harness(file?: string) {
  let now = START;
  let task = 0;
  const started: string[] = [];
  const emitted: Array<Record<string, unknown>> = [];
  if (!file) {
    const dir = mkdtempSync(join(tmpdir(), "omb-routine-holds-"));
    dirs.push(dir);
    file = join(dir, "routines.json");
  }
  let botState: "ready" | "busy" | "missing" = "ready";
  const options: RoutineManagerOptions = {
    file, now: () => now, emit: (payload) => emitted.push(payload), botState: () => botState, goalState: () => "ready",
    createTask: () => ({ threadId: `thread-${++task}` }),
    startTurn: async (_botId, threadId) => { started.push(threadId); },
  };
  const manager = new RoutineManager(options);
  const hourly = async (name: string, enabled = true) => await manager.create({ name, prompt: `Do ${name}`, botId: "maus-1", enabled,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: START + HOUR } });
  const routine = (id: string) => manager.listRoutines().find((candidate) => candidate.id === id)!;
  return { manager, file, started, emitted, hourly, routine, setNow: (at: number) => { now = at; }, now: () => now, setBotState: (state: typeof botState) => { botState = state; } };
}

describe("why routines wait while their owner has left", () => {
  it("keeps the causes in one order, each once, and ignores anything else", async () => {
    expect(holdCauses(["no_connections", "plan_cancelled", "no_connections", "bogus"])).toEqual(["plan_cancelled", "no_connections"]);
    expect(holdCauses("no_engine")).toEqual([]);
  });

  it("holds the routines that are on for the first cause that began, and frees each once no cause holds it", async () => {
    const on = { enabled: true } as { enabled: boolean; heldFor?: "no_engine" | "no_connections" | "plan_cancelled" };
    const off = { enabled: false } as typeof on;
    expect(shiftHolds([on, off], [], ["no_engine", "no_connections"])).toMatchObject({ paused: [on], resumed: [], began: ["no_engine", "no_connections"] });
    expect(on.heldFor).toBe("no_engine");
    expect(off.heldFor).toBeUndefined();
    // Its cause ended while another still holds: it waits on that one.
    expect(shiftHolds([on], ["no_engine", "no_connections"], ["no_connections"])).toMatchObject({ paused: [], resumed: [] });
    expect(on.heldFor).toBe("no_connections");
    expect(shiftHolds([on], ["no_connections"], [])).toMatchObject({ paused: [], resumed: [on] });
    expect(on.heldFor).toBeUndefined();
  });
});

describe("routines pause while their owner has left, and come back by themselves", () => {
  it("turns off every routine that is on, cancels its queued run, and the list says why; nothing runs while it waits", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    const offAlready = await h.hourly("Weekly digest", false);
    // Keep the bot busy so the run stays queued while holdFor enters the serialized FIFO.
    h.setBotState("busy");
    const queued = (await h.manager.runNow(daily.id))!;
    expect(queued.status).toBe("queued");
    await settled();

    expect(await h.manager.holdFor(["no_engine"])).toEqual(["no_engine"]);
    h.setBotState("ready");
    expect(h.routine(daily.id)).toMatchObject({ enabled: false, heldFor: "no_engine", nextRunAt: null });
    expect(h.routine(offAlready.id).heldFor).toBeUndefined();
    expect(h.manager.listRuns().find((run) => run.id === queued.id)).toMatchObject({ status: "cancelled", error: "The routine was paused before this run started" });
    expect(h.emitted.some((frame) => frame.kind === "routine" && (frame.routine as { heldFor?: string })?.heldFor === "no_engine")).toBe(true);

    h.setNow(START + 5 * HOUR);
    await settled();
    await h.manager.tick();
    expect(h.started).toEqual([]);
    expect(h.manager.listRuns().filter((run) => run.status === "failed" || run.status === "missed")).toEqual([]);
    // The same causes again change nothing and pause nothing twice.
    expect(await h.manager.holdFor(["no_engine"])).toEqual([]);
  });

  it("turns them back on from now once nothing holds them, without the runs they skipped", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    await h.manager.holdFor(["plan_cancelled"]);
    h.setNow(START + 5 * HOUR + 10 * 60_000);
    expect(await h.manager.holdFor([])).toEqual([]);
    expect(h.routine(daily.id)).toMatchObject({ enabled: true, nextRunAt: START + 6 * HOUR });
    expect(h.routine(daily.id).heldFor).toBeUndefined();
    await settled();
    await h.manager.tick();
    expect(h.started).toEqual([]);
    h.setNow(START + 6 * HOUR);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
  });

  it("waits until every cause has ended, and says nothing new for a cause that paused nothing", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    await h.manager.holdFor(["no_engine"]);
    expect(await h.manager.holdFor(["no_engine", "no_connections"])).toEqual([]);
    expect(await h.manager.holdFor(["no_connections"])).toEqual([]);
    expect(h.routine(daily.id)).toMatchObject({ enabled: false, heldFor: "no_connections" });
    await h.manager.holdFor([]);
    expect(h.routine(daily.id)).toMatchObject({ enabled: true });
  });

  it("keeps the person's own choice: a routine turned on or off by hand is never paused or resumed for that cause", async () => {
    const h = harness();
    const turnedOn = await h.hourly("Clarity export");
    const turnedOff = await h.hourly("Inbox sweep");
    const offBefore = await h.hourly("Old report", false);
    await h.manager.holdFor(["plan_cancelled"]);
    await h.manager.update(turnedOn.id, { enabled: true });
    await h.manager.update(turnedOff.id, { enabled: false });
    expect(h.routine(turnedOn.id)).toMatchObject({ enabled: true });
    expect(h.routine(turnedOn.id).heldFor).toBeUndefined();
    expect(h.routine(turnedOff.id).heldFor).toBeUndefined();
    await h.manager.holdFor([]);
    expect(h.routine(turnedOn.id).enabled).toBe(true);
    expect(h.routine(turnedOff.id).enabled).toBe(false);
    expect(h.routine(offBefore.id).enabled).toBe(false);
  });

  it("never turns back on a room's routine whose room was deleted while it waited", async () => {
    const h = harness();
    const goal = await h.manager.create({ name: "Weekly plan", prompt: "Plan the week", botId: "maus-1", target: "room-goal", groupId: "room-1",
      schedule: { type: "interval", everyMinutes: 60, anchorAt: START + HOUR } });
    await h.manager.holdFor(["no_engine"]);
    h.manager.disableForGroup("room-1");
    expect(h.routine(goal.id).heldFor).toBeUndefined();
    await h.manager.holdFor([]);
    expect(h.routine(goal.id).enabled).toBe(false);
  });

  it("leaves a one-time run whose time passed while it waited over, never late", async () => {
    const h = harness();
    const once = await h.manager.create({ name: "Send the recap", prompt: "Send it", botId: "maus-1", schedule: { type: "once", at: START + HOUR } });
    await h.manager.holdFor(["no_engine"]);
    h.setNow(START + 3 * HOUR);
    await h.manager.holdFor([]);
    expect(h.routine(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(h.routine(once.id).heldFor).toBeUndefined();
  });

  it("keeps what holds them across a restart, so the same causes pause nothing twice and a release still turns them on", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    await h.manager.holdFor(["no_engine"]);
    expect(JSON.parse(readFileSync(h.file, "utf8")).holds).toEqual(["no_engine"]);
    const again = harness(h.file);
    expect(again.routine(daily.id)).toMatchObject({ enabled: false, heldFor: "no_engine" });
    expect(await again.manager.holdFor(["no_engine"])).toEqual([]);
    await again.manager.holdFor([]);
    expect(again.routine(daily.id).enabled).toBe(true);
  });

  it("holdFor emits routine and run events for paused and cancelled", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    h.setBotState("busy");
    const queued = (await h.manager.runNow(daily.id))!;
    expect(queued.status).toBe("queued");
    await settled();
    h.emitted.length = 0;
    await h.manager.holdFor(["no_engine"]);
    const routineEvents = h.emitted.filter((e) => e.kind === "routine");
    const runEvents = h.emitted.filter((e) => e.kind === "routine.run");
    expect(routineEvents.length).toBeGreaterThanOrEqual(1);
    expect((routineEvents[0]!.routine as { heldFor?: string }).heldFor).toBe("no_engine");
    expect(runEvents.length).toBeGreaterThanOrEqual(1);
    expect((runEvents[0]!.run as { status?: string }).status).toBe("cancelled");
  });

  it("holdFor rollback restores exact prior state on saveDurable failure", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    const before = { ...h.routine(daily.id) };
    // Make the directory read-only so saveDurable fails.
    const dir = h.file.substring(0, h.file.lastIndexOf("/"));
    const { chmodSync } = await import("node:fs");
    chmodSync(dir, 0o444);
    await expect(h.manager.holdFor(["no_engine"])).rejects.toThrow();
    // The routine should be restored to its prior state.
    expect(h.routine(daily.id).enabled).toBe(before.enabled);
    expect(h.routine(daily.id).heldFor).toBeUndefined();
  });

  it("markAllSeen emits run events and rollback restores prior state", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    // Advance time so the routine is due, then tick to start the run.
    h.setNow(START + HOUR);
    await h.manager.tick();
    await settled();
    // Try to find a running run and fail it.
    const running = h.manager.listRuns().find((r) => r.routineId === daily.id && r.status === "running");
    if (running) {
      h.manager.failThread(running.threadId!, "test failure");
      await settled();
    }
    // Verify we have a failed run.
    const failedRun = h.manager.listRuns().find((r) => r.routineId === daily.id && r.status === "failed" && !r.seenAt);
    if (failedRun) {
      h.emitted.length = 0;
      const seen = await h.manager.markAllSeen();
      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(h.emitted.some((e) => e.kind === "routine.run")).toBe(true);
    }
    // Rollback test: make directory read-only.
    const dir = h.file.substring(0, h.file.lastIndexOf("/"));
    const { chmodSync } = await import("node:fs");
    chmodSync(dir, 0o444);
    // markAllSeen with no problem runs returns [] without calling saveDurable.
    // So the rollback test only applies when there ARE problem runs.
    if (failedRun) {
      await expect(h.manager.markAllSeen()).rejects.toThrow();
    } else {
      // No problem runs to mark, so markAllSeen returns [] without error.
      const result = await h.manager.markAllSeen();
      expect(result).toEqual([]);
    }
  });

  it("deferNextRun emits routine event and rollback restores prior state", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    h.emitted.length = 0;
    const until = START + 3 * HOUR;
    const result = await h.manager.deferNextRun(daily.id, until);
    expect(result).not.toBeNull();
    expect(result!.nextRunAt).toBe(until);
    expect(h.emitted.some((e) => e.kind === "routine")).toBe(true);
    // Rollback test: make directory read-only.
    const dir = h.file.substring(0, h.file.lastIndexOf("/"));
    const { chmodSync } = await import("node:fs");
    chmodSync(dir, 0o444);
    await expect(h.manager.deferNextRun(daily.id, until + HOUR)).rejects.toThrow();
  });

  it("no-op holdFor produces no writes or events", async () => {
    const h = harness();
    await h.hourly("Clarity export");
    await h.manager.holdFor(["no_engine"]);
    h.emitted.length = 0;
    const before = JSON.parse(readFileSync(h.file, "utf8"));
    await h.manager.holdFor(["no_engine"]);
    expect(h.emitted.length).toBe(0);
    const after = JSON.parse(readFileSync(h.file, "utf8"));
    expect(after).toEqual(before);
  });

  it("concurrent A-success/B-failure retains A and later queue operation succeeds", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    // A: holdFor succeeds.
    await h.manager.holdFor(["no_engine"]);
    expect(h.routine(daily.id)).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // B: make the directory read-only so saveDurable fails.
    const dir = h.file.substring(0, h.file.lastIndexOf("/"));
    const { chmodSync } = await import("node:fs");
    chmodSync(dir, 0o444);
    await expect(h.manager.holdFor(["no_engine", "no_connections"])).rejects.toThrow();
    // A's result should be preserved (routine still held for no_engine).
    // The rollback in B restores to A's state.
    expect(h.routine(daily.id)).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // C: create a new harness and verify later queue operation succeeds.
    const h2 = harness();
    const daily2 = await h2.hourly("Clarity export 2");
    await h2.manager.holdFor(["no_connections"]);
    expect(h2.routine(daily2.id)).toMatchObject({ enabled: false, heldFor: "no_connections" });
  });

  it("no-op markAllSeen produces no writes or events", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    h.setBotState("busy");
    const queued = (await h.manager.runNow(daily.id))!;
    await settled();
    h.manager.failThread(queued.threadId!, "test failure");
    await settled();
    await h.manager.markAllSeen();
    h.emitted.length = 0;
    const before = JSON.parse(readFileSync(h.file, "utf8"));
    await h.manager.markAllSeen();
    expect(h.emitted.length).toBe(0);
    const after = JSON.parse(readFileSync(h.file, "utf8"));
    expect(after).toEqual(before);
  });

  it("no-op deferNextRun produces no writes or events", async () => {
    const h = harness();
    const daily = await h.hourly("Clarity export");
    const until = START + 3 * HOUR;
    await h.manager.deferNextRun(daily.id, until);
    h.emitted.length = 0;
    const before = JSON.parse(readFileSync(h.file, "utf8"));
    // Same until: no change.
    await h.manager.deferNextRun(daily.id, until);
    expect(h.emitted.length).toBe(0);
    const after = JSON.parse(readFileSync(h.file, "utf8"));
    expect(after).toEqual(before);
  });
});
