import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { barredRoutines, BARRED_WHILE_RUNNING } from "./routine-barred.ts";
import { RoutineManager, type RoutineInput } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const START = Date.parse("2026-10-30T06:00:00Z"), HOUR = 60 * 60_000;
const settled = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-barred-"));
  dirs.push(dir);
  const at = { now: START }, barred = new Set<string>(), waiting = new Set<string>(), started: string[] = [], interrupted: string[] = [];
  const emitted: Array<Record<string, unknown>> = [];
  const file = join(dir, "routines.json");
  const make = () => new RoutineManager({
    file, now: () => at.now, emit: (payload) => emitted.push(payload), botState: () => "ready", goalState: () => "ready", barred: (id) => barred.has(id), waits: (id) => waiting.has(id),
    createTask: () => ({ threadId: `thread-${started.length + 1}` }), startTurn: async (_botId, threadId) => { started.push(threadId); },
    interruptTurn: async (_botId, threadId) => { interrupted.push(threadId); },
  });
  const manager = make();
  const routine = (schedule: RoutineInput["schedule"], more: Partial<RoutineInput> = {}) => manager.create({ name: "Tidy", prompt: "Tidy up", botId: "helpdesk", schedule, ...more } as RoutineInput);
  const now = (id: string, held = manager) => held.listRoutines().find((one) => one.id === id)!;
  return { manager, make, at, barred, waiting, started, interrupted, emitted, routine, now };
}

it("switches off, instead of running, what its author may no longer have run, however it was to start", async () => {
  const h = harness();
  const daily = h.routine({ type: "interval", everyMinutes: 60, anchorAt: START + HOUR }), once = h.routine({ type: "once", at: START + HOUR }), kept = h.routine({ type: "once", at: START + HOUR });
  const event = h.routine({ type: "event" }, { script: { code: "return { state: event };" } });
  for (const one of [daily, once, event]) h.barred.add(one.id);
  h.manager.enqueueEvent(event.id, { id: "delivery-1", type: "push", data: {} });
  h.at.now += HOUR;
  await h.manager.tick();
  expect(h.started, "only the one whose author still has the bot").toHaveLength(1);
  for (const one of [daily, once, event]) expect(h.now(one.id), one.schedule.type).toMatchObject({ enabled: false, nextRunAt: null });
  expect(h.now(kept.id).enabled).toBe(false);
  expect(h.manager.listRuns().filter((run) => run.routineId !== kept.id).map((run) => [run.routineId, run.status])).toEqual([[event.id, "cancelled"]]);
});

it("starts nothing of one that waits, keeps it on, and runs it once the wait is over", async () => {
  const h = harness();
  const daily = h.routine({ type: "interval", everyMinutes: 60, anchorAt: START + HOUR }), other = h.routine({ type: "daily", time: "09:00" } as RoutineInput["schedule"]);
  const waits = [daily, other];
  for (const one of waits) h.waiting.add(one.id);
  h.manager.runNow(other.id);
  h.at.now += HOUR;
  await h.manager.tick();
  expect(h.started).toEqual([]);
  expect(waits.map((one) => h.now(one.id).enabled)).toEqual([true, true]);
  h.waiting.clear();
  await h.manager.tick();
  expect(h.started).toHaveLength(2);
});

it("does not run one that is off either, and leaves no failure behind", async () => {
  const h = harness(), daily = h.routine({ type: "daily", time: "09:00" } as RoutineInput["schedule"]);
  h.barred.add(daily.id);
  h.manager.endBarred();
  const run = h.manager.runNow(daily.id)!;
  await settled();
  await h.manager.tick();
  expect(h.started).toEqual([]);
  expect(h.manager.listRuns().find((one) => one.id === run.id)).toMatchObject({ status: "cancelled", error: "The routine was paused before this run started" });
});

it("is off as soon as access changes, says so once, and stays off when access comes back", async () => {
  const h = harness(), daily = h.routine({ type: "interval", everyMinutes: 60, anchorAt: START + HOUR });
  h.manager.endBarred();
  expect(h.now(daily.id).enabled).toBe(true);
  h.barred.add(daily.id);
  h.emitted.length = 0;
  h.manager.endBarred();
  h.manager.endBarred();
  expect(h.emitted.filter((frame) => frame.kind === "routine")).toHaveLength(1);
  h.barred.clear();
  h.at.now += 3 * HOUR;
  await h.manager.tick();
  expect(h.started).toEqual([]);
  const again = h.make();
  expect(h.now(daily.id, again)).toMatchObject({ enabled: false, nextRunAt: null });
  again.update(daily.id, { enabled: true });
  h.at.now += HOUR;
  await again.tick();
  expect(h.started, "theirs to turn on again").toHaveLength(1);
});

it("stops the run going on now, so it brings nothing to someone who lost the bot", async () => {
  const h = harness(), daily = h.routine({ type: "interval", everyMinutes: 60, anchorAt: START + HOUR }), byHand = h.routine({ type: "daily", time: "09:00" } as RoutineInput["schedule"]);
  h.manager.update(byHand.id, { enabled: false });
  h.at.now += HOUR;
  await h.manager.tick();
  h.manager.runNow(byHand.id);
  await h.manager.tick();
  expect(h.manager.listRuns().map((run) => run.status)).toEqual(["running", "running"]);
  for (const one of [daily, byHand]) h.barred.add(one.id);
  h.manager.endBarred();
  await settled();
  expect(h.manager.listRuns().map((run) => [run.status, run.error])).toEqual([["cancelled", BARRED_WHILE_RUNNING], ["cancelled", BARRED_WHILE_RUNNING]]);
  expect(h.interrupted.sort()).toEqual([...h.started].sort());
});

it("names what is on, held, or has a run although off", () => {
  const routines = [{ id: "on", enabled: true }, { id: "off", enabled: false }, { id: "held", enabled: false, heldFor: "no_engine" }, { id: "asked", enabled: false }, { id: "busy", enabled: false }, { id: "fine", enabled: true }] as never;
  expect(barredRoutines(routines, [{ routineId: "asked", status: "queued" }, { routineId: "off", status: "completed" }, { routineId: "busy", status: "running" }] as never, (id) => id !== "fine").map((one) => one.id)).toEqual(["on", "held", "asked", "busy"]);
});
