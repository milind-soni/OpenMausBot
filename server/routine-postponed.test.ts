import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { postponedRoutines, waitsForResume } from "./routine-postponed.ts";
import { RoutineManager, type RoutineInput } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const START = Date.parse("2026-10-30T06:00:00Z"), MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-postponed-"));
  dirs.push(dir);
  const at = { now: START }, held = new Set<string>(), capped = new Map<string, number>(), started: string[] = [];
  const file = join(dir, "routines.json");
  const make = () => new RoutineManager({
    file, now: () => at.now, botState: () => "ready", goalState: () => "ready",
    held: (botId) => held.has(botId), pausedText: (botId) => (held.has(botId) ? "Paused" : null),
    capSkip: (botId, routineId) => (capped.has(botId) ? { behind: `cap:${routineId}:server:month:usd:2026-10`, resetsAt: capped.get(botId)!, words: (count) => ({ text: `Skipped ${count}`, codes: {} }) } : null),
    createTask: () => ({ threadId: `thread-${started.length + 1}` }), startTurn: async (botId) => { started.push(botId); }, interruptTurn: async () => {},
  });
  let manager = make();
  return {
    at, held, capped, started,
    get manager() { return manager; },
    restart: () => { manager = make(); },
    routine: (schedule: RoutineInput["schedule"], more: Partial<RoutineInput> = {}) => manager.create({ name: "Send the report", prompt: "Send it", botId: "helpdesk", schedule, ...more } as RoutineInput),
    now: (id: string) => manager.listRoutines().find((one) => one.id === id)!,
    async tickAt(time: number) { at.now = time; await manager.tick(); },
  };
}

describe("a one-time automation whose bot is paused when it comes due", () => {
  it("is not used up: it waits, runs once when the bot is resumed however late that is, and is then done", async () => {
    const h = harness(), once = h.routine({ type: "once", at: START + HOUR });
    h.held.add("helpdesk");
    await h.tickAt(START + HOUR);
    await h.tickAt(START + 2 * DAY);
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.now(once.id)).toMatchObject({ enabled: true, nextRunAt: START + HOUR });
    expect(h.manager.nextDueAt(), "nothing to wake up for").toBeNull();
    expect(h.manager.wakeHold(), "nothing to stay awake for").toMatchObject({ hold: false });

    h.held.clear();
    h.manager.endWaits();
    expect(h.now(once.id)).toMatchObject({ enabled: true, nextRunAt: START + 2 * DAY });
    await h.manager.tick();
    expect(h.started).toEqual(["helpdesk"]);
    expect(h.now(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
    h.manager.endWaits();
    await h.tickAt(START + 3 * DAY);
    expect(h.started).toHaveLength(1);
  });

  it("still waits after a restart", async () => {
    const h = harness(), once = h.routine({ type: "once", at: START + HOUR });
    h.held.add("helpdesk");
    await h.tickAt(START + HOUR);
    h.at.now = START + DAY;
    h.restart();
    await h.manager.tick();
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.now(once.id)).toMatchObject({ enabled: true, nextRunAt: START + HOUR });
    h.held.clear();
    h.manager.endWaits();
    await h.manager.tick();
    expect(h.started).toEqual(["helpdesk"]);
  });

  it("runs at its own time when the bot is resumed before that, and one on a schedule just skips", async () => {
    const h = harness(), once = h.routine({ type: "once", at: START + 2 * HOUR }), hourly = h.routine({ type: "interval", everyMinutes: 60, anchorAt: START + HOUR }, { botId: "payroll" });
    h.held.add("helpdesk").add("payroll");
    await h.tickAt(START + HOUR);
    h.held.clear();
    h.manager.endWaits();
    expect(h.now(once.id)).toMatchObject({ nextRunAt: START + 2 * HOUR });
    expect(h.now(hourly.id)).toMatchObject({ nextRunAt: START + 2 * HOUR });
    await h.manager.tick();
    expect(h.started).toEqual([]);
    await h.tickAt(START + 2 * HOUR);
    expect(h.started.sort()).toEqual(["helpdesk", "payroll"]);
  });

  it("runs for the bots that are not paused", async () => {
    const h = harness();
    h.routine({ type: "once", at: START + HOUR }, { botIds: ["helpdesk", "payroll"] });
    h.held.add("helpdesk");
    await h.tickAt(START + HOUR);
    expect(h.started).toEqual(["payroll"]);
  });
});

describe("a one-time automation that met a reached limit", () => {
  it("runs as soon as the limit is raised, not on the day it resets", async () => {
    const h = harness(), once = h.routine({ type: "once", at: START + HOUR });
    h.capped.set("helpdesk", START + 2 * DAY);
    await h.tickAt(START + HOUR);
    expect(h.now(once.id)).toMatchObject({ enabled: true, nextRunAt: START + 2 * DAY });
    h.at.now = START + 3 * HOUR;
    h.manager.endWaits();
    expect(h.now(once.id), "still reached").toMatchObject({ nextRunAt: START + 2 * DAY });
    h.capped.clear();
    h.manager.endWaits();
    await h.manager.tick();
    expect(h.started).toEqual(["helpdesk"]);
    expect(h.now(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("keeps the time someone gave it since", async () => {
    const h = harness(), once = h.routine({ type: "once", at: START + HOUR });
    h.capped.set("helpdesk", START + 2 * DAY);
    await h.tickAt(START + HOUR);
    h.at.now = START + 2 * HOUR;
    h.manager.update(once.id, { schedule: { type: "once", at: START + 5 * DAY } });
    h.capped.clear();
    h.manager.endWaits();
    expect(h.now(once.id)).toMatchObject({ nextRunAt: START + 5 * DAY });
  });
});

it("picks only the one-time automations that are on and may start", () => {
  const routine = { id: "one", enabled: true, target: "bot", botId: "helpdesk", schedule: { type: "once", at: START }, nextRunAt: START, updatedAt: START } as never as Parameters<typeof waitsForResume>[0];
  const held = (botId: string) => botId === "helpdesk";
  expect(waitsForResume(routine, { held })).toBe(true);
  expect(waitsForResume({ ...routine, schedule: { type: "interval", everyMinutes: 60, anchorAt: START } }, { held })).toBe(false);
  expect(waitsForResume({ ...routine, botIds: ["helpdesk", "payroll"] }, { held }), "one of its bots may start").toBe(false);
  expect(postponedRoutines([routine], [], START, { held })).toEqual([]);
  expect(postponedRoutines([routine, { ...routine, enabled: false }, { ...routine, nextRunAt: null }, { ...routine, nextRunAt: START + 1 }], [], START, {})).toEqual([routine]);
});
