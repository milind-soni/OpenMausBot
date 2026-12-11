import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanRoutineBots, earliestLanePlan, MAX_ROUTINE_BOTS, occurrenceRoutineId, occurrenceRow, routineBots } from "./routine-lanes.ts";
import { afterRunSpacing } from "./routine-failure-spacing.ts";
import { loadRoutine } from "./routine-load.ts";
import { nextOccurrence, RoutineManager, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = Date.parse("2026-12-01T08:00:00Z");
const base: RoutineInput = {
  name: "Morning sweep", prompt: "Sweep your inbox", botId: "bot-a", botIds: ["bot-a", "bot-b"],
  schedule: { type: "interval", everyMinutes: 5, anchorAt: START },
};

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-bots-"));
  dirs.push(dir);
  let now = START;
  let thread = 0;
  const started: Array<{ botId: string; threadId: string }> = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => now,
    botState: () => "ready",
    createTask: () => ({ threadId: `thread-${++thread}` }),
    startTurn: async (botId, threadId) => { started.push({ botId, threadId }); },
  };
  const manager = new RoutineManager(options);
  const finish = (threadId: string) => manager.handleRuntimeEvent({
    eventId: `done-${threadId}`, provider: "fake", threadId, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true,
  });
  return { manager, options, started, finish, setNow: (value: number) => (now = value) };
}

describe("routine bots", () => {
  it("keeps the routine's own bot first, drops repeats and stays unset for one bot", () => {
    expect(cleanRoutineBots("bot-a", ["bot-b", " bot-a ", "bot-b", "", 7])).toEqual(["bot-a", "bot-b"]);
    expect(cleanRoutineBots("bot-a", ["bot-a"])).toBeUndefined();
    expect(cleanRoutineBots("bot-a", undefined)).toBeUndefined();
    expect(cleanRoutineBots("bot-a", Array.from({ length: 20 }, (_, i) => `bot-${i}`))).toHaveLength(MAX_ROUTINE_BOTS);
    expect(routineBots({ botId: "bot-a" })).toEqual(["bot-a"]);
    expect(routineBots({ botId: "bot-a", botIds: ["bot-b", "bot-a"] })).toEqual(["bot-a", "bot-b"]);
  });

  it("keeps the routine's own bot on the old occurrence id and gives other bots a short one", () => {
    const routine = { botId: "bot-a", botIds: ["bot-a", "team-support-bot-eu", "team-support-bot-us"] };
    expect(occurrenceRoutineId(routine, "r1", "bot-a")).toBe("r1");
    const eu = occurrenceRoutineId(routine, "r1", "team-support-bot-eu"), us = occurrenceRoutineId(routine, "r1", "team-support-bot-us");
    expect(eu).toMatch(/^r1:[0-9a-f]{16}$/);
    expect(eu).not.toBe(us);
    expect(occurrenceRoutineId({ botId: "bot-a" }, "r1", "bot-z")).toBe("r1");
  });

  it("starts one run per bot when a routine is due, each in its own chat", async () => {
    const h = harness();
    h.manager.create(base);
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.map((start) => start.botId).sort()).toEqual(["bot-a", "bot-b"]);
    const runs = h.manager.listRuns().filter((run) => !run.skipped);
    expect(runs.map((run) => run.botId).sort()).toEqual(["bot-a", "bot-b"]);
    expect(new Set(runs.map((run) => run.threadId)).size).toBe(2);
  });

  it("does not let one bot's running turn skip another bot's occurrence", async () => {
    const h = harness();
    h.manager.create(base);
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.length).toBe(2);
    const b = h.started.find((start) => start.botId === "bot-b")!;
    h.finish(b.threadId);
    h.setNow(START + 10 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.filter((start) => start.botId === "bot-b").length).toBe(2);
    expect(h.started.filter((start) => start.botId === "bot-a")).toHaveLength(1);
    expect(h.manager.listRoutines()[0].skippedRuns).toBe(1);
  });

  it("runs every bot on Run now", async () => {
    const h = harness();
    const routine = h.manager.create(base);
    h.manager.runNow(routine.id);
    await expect.poll(() => h.started.map((start) => start.botId).sort()).toEqual(["bot-a", "bot-b"]);
  });

  it("keeps a single-bot routine to one run", async () => {
    const h = harness();
    h.manager.create({ ...base, botIds: undefined });
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.length).toBe(1);
    expect(h.started[0].botId).toBe("bot-a");
    expect(h.manager.listRoutines()[0].botIds).toBeUndefined();
  });

  it("saves the bots, reloads them, and swaps the routine's own bot on update", () => {
    const h = harness();
    const routine = h.manager.create(base);
    expect(routine.botIds).toEqual(["bot-a", "bot-b"]);
    expect(new RoutineManager(h.options).listRoutines()[0].botIds).toEqual(["bot-a", "bot-b"]);
    expect(loadRoutine({ ...routine, botIds: ["bot-a"] }, START)?.botIds).toBeUndefined();
    expect(h.manager.update(routine.id, { botId: "bot-b" })!.botIds).toEqual(["bot-b", "bot-a"]);
    expect(h.manager.update(routine.id, { botId: "bot-c" })!.botIds).toEqual(["bot-c", "bot-a"]);
    expect(h.manager.update(routine.id, { botIds: null })!.botIds).toBeUndefined();
  });

  it("treats a padded bot id on update like the same bot id", () => {
    const h = harness();
    const routine = h.manager.create(base);
    expect(h.manager.update(routine.id, { botId: " bot-b " })!.botIds).toEqual(["bot-b", "bot-a"]);
  });

  it("refuses several bots for a kept conversation or a usage limit reset", () => {
    const h = harness();
    expect(() => h.manager.create({ ...base, sameConversation: true })).toThrow(/several bots/);
    expect(() => h.manager.create({ ...base, schedule: { type: "limit_reset", engine: "claude" } as never })).toThrow(/several bots/);
    expect(h.manager.listRoutines()).toHaveLength(0);
  });

  it("refuses a script for several bots, on create and on update", () => {
    const h = harness();
    const script = { code: "return null;" };
    expect(() => h.manager.create({ ...base, script })).toThrow(/for one bot/);
    const several = h.manager.create(base);
    expect(() => h.manager.update(several.id, { script })).toThrow(/for one bot/);
    expect(h.manager.routineById(several.id)?.script).toBeUndefined();
    const scripted = h.manager.create({ ...base, botIds: undefined, sameConversation: false, script });
    expect(() => h.manager.update(scripted.id, { botIds: ["bot-a", "bot-b"] })).toThrow(/for one bot/);
    expect(h.manager.routineById(scripted.id)?.botIds).toBeUndefined();
  });

  it("keeps a chosen model for several bots", () => {
    const h = harness();
    const model = { instanceId: "claude", model: "claude-sonnet-5" };
    expect(h.manager.create({ ...base, modelSelection: model })).toMatchObject({ botIds: ["bot-a", "bot-b"], modelSelection: model });
  });

  it("runs a once-only routine one time for each of its bots, then switches it off", async () => {
    const h = harness();
    h.manager.create({ ...base, schedule: { type: "once", at: START + 60_000 } });
    h.setNow(START + 60_000); await h.manager.tick();
    await expect.poll(() => h.started.map((start) => start.botId).sort()).toEqual(["bot-a", "bot-b"]);
    expect(h.manager.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });
    for (const start of h.started) h.finish(start.threadId);
    h.setNow(START + 120_000); await h.manager.tick();
    expect(h.started).toHaveLength(2);
  });

  it("uses up a once-only routine when one of its bots is capped: that bot's run is skipped, the others run", async () => {
    const h = harness();
    const words = (count: number) => ({ text: `Skipped ${count}: the cap is reached`, codes: {} });
    h.options.capSkip = (botId) => (botId === "bot-b" ? { behind: "cap:bot-b:day", resetsAt: START + 86_400_000, words } : null);
    const manager = new RoutineManager(h.options);
    manager.create({ ...base, schedule: { type: "once", at: START + 60_000 } });
    h.setNow(START + 60_000); await manager.tick();
    await expect.poll(() => h.started.map((start) => start.botId)).toEqual(["bot-a"]);
    expect(manager.listRuns().find((run) => run.botId === "bot-b")).toMatchObject({ status: "missed" });
    expect(manager.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("keeps a once-only routine every bot was capped for until the last cap resets, then runs it for each bot", async () => {
    const h = harness();
    const words = (count: number) => ({ text: `Skipped ${count}: the cap is reached`, codes: {} });
    let capped = true;
    h.options.capSkip = (botId) => (capped ? { behind: `cap:${botId}`, resetsAt: START + (botId === "bot-a" ? 2 : 3) * 3_600_000, words } : null);
    const manager = new RoutineManager(h.options);
    manager.create({ ...base, schedule: { type: "once", at: START + 60_000 } });
    h.setNow(START + 60_000); await manager.tick();
    expect(h.started).toHaveLength(0);
    expect(manager.listRoutines()[0]).toMatchObject({ enabled: true, nextRunAt: START + 3 * 3_600_000, schedule: { type: "once", at: START + 3 * 3_600_000 } });
    capped = false;
    h.setNow(START + 3 * 3_600_000); await manager.tick();
    await expect.poll(() => h.started.map((start) => start.botId).sort()).toEqual(["bot-a", "bot-b"]);
    expect(manager.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("stays due while any of its bots is not paused", () => {
    const h = harness();
    let paused = new Set(["bot-a"]);
    h.options.pausedText = (botId) => (paused.has(botId) ? "Paused" : null);
    const manager = new RoutineManager(h.options);
    manager.create(base);
    expect(manager.nextDueAt()).toBe(START + 5 * 60_000);
    expect(manager.scheduleReport().nextDueAt).toBe(START + 5 * 60_000);
    paused = new Set(["bot-a", "bot-b"]);
    expect(manager.nextDueAt()).toBeNull();
    expect(manager.scheduleReport().nextDueAt).toBeNull();
  });

  it("plans the next run per bot, so one bot's failed runs never push back another bot's run", () => {
    const hourly = { type: "interval" as const, everyMinutes: 60, anchorAt: START };
    const routine = { id: "r1", botId: "bot-a", botIds: ["bot-a", "bot-b"] as string[] | undefined, enabled: true, updatedAt: START - 1, schedule: hourly, nextRunAt: START + 3 * 3_600_000 };
    const failed = [1, 2, 3].map((n) => ({ id: `f${n}`, routineId: "r1", botId: "bot-a", laneId: "r1", status: "failed", createdAt: START + n * 3_600_000 - 60_000,
      startedAt: START + n * 3_600_000 - 60_000, finishedAt: START + 3 * 3_600_000 - 40 * 60_000 + n })) as unknown as RoutineRun[];
    const now = START + 3 * 3_600_000 - 30 * 60_000, plan = (runs: readonly RoutineRun[]) => afterRunSpacing(routine, runs, now, nextOccurrence);
    expect(plan(failed).nextRunAt).toBe(START + 4 * 3_600_000);
    expect(earliestLanePlan(routine, failed, plan).nextRunAt).toBe(START + 3 * 3_600_000);
    expect(earliestLanePlan(routine, failed, plan, (botId) => botId === "bot-b").nextRunAt).toBe(START + 4 * 3_600_000);
    expect(earliestLanePlan({ ...routine, botIds: undefined }, failed, plan).nextRunAt).toBe(START + 4 * 3_600_000);
  });

  it("keeps the routine due at the next run of a bot whose runs did not fail while another bot's failed runs are spaced", async () => {
    const h = harness();
    let paused = new Set(["bot-b"]);
    h.options.pausedText = (botId) => (paused.has(botId) ? "Paused" : null);
    const manager = new RoutineManager(h.options);
    manager.create({ ...base, schedule: { type: "interval", everyMinutes: 60, anchorAt: START } });
    for (const hour of [1, 2, 3]) {
      h.setNow(START + hour * 3_600_000); await manager.tick();
      await expect.poll(() => h.started.length).toBe(hour);
      h.setNow(START + hour * 3_600_000 + 60_000);
      manager.handleRuntimeEvent({ eventId: `fail-${hour}`, provider: "fake", threadId: h.started[hour - 1].threadId,
        createdAt: new Date(START + hour * 3_600_000 + 60_000).toISOString(), type: "turn.completed", ok: false, stopReason: "refusal" });
    }
    expect(h.started.map((start) => start.botId)).toEqual(["bot-a", "bot-a", "bot-a"]);
    expect(manager.listRuns().filter((run) => run.botId === "bot-a" && run.status === "failed")).toHaveLength(3);
    paused = new Set();
    expect(manager.nextDueAt()).toBe(START + 4 * 3_600_000);
  });

  it("refuses a kept computer when any of its bots works on its team's computer", () => {
    const h = harness();
    h.options.teamComputer = (botId) => botId === "bot-b";
    expect(() => new RoutineManager(h.options).create({ ...base, computer: "local" })).toThrow();
    const routine = new RoutineManager(h.options).create({ ...base, botIds: undefined, computer: "local" });
    expect(routine.computer).toBe("local");
  });

  it("takes a deleted bot out of the routines it ran for", () => {
    const h = harness();
    const routine = h.manager.create({ ...base, botIds: ["bot-a", "bot-b", "bot-c"] });
    h.manager.removeForBot("bot-b");
    expect(h.manager.listRoutines()[0].botIds).toEqual(["bot-a", "bot-c"]);
    h.manager.removeForBot("bot-c");
    expect(h.manager.listRoutines()[0].botIds).toBeUndefined();
    expect(h.manager.update(routine.id, { enabled: false })!.enabled).toBe(false);
    expect(new RoutineManager(h.options).listRoutines()[0].botIds).toBeUndefined();
  });
  it("keeps a removed bot's unfinished run on its own lane, so it never holds back the bot that stays", async () => {
    const h = harness();
    const routine = h.manager.create(base);
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.length).toBe(2);
    h.finish(h.started.find((start) => start.botId === "bot-a")!.threadId);
    h.manager.update(routine.id, { botIds: null });
    h.setNow(START + 10 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.filter((start) => start.botId === "bot-a").length).toBe(2);
    expect(h.manager.listRoutines()[0].skippedRuns ?? 0).toBe(0);
  });

  it("keeps each run's occurrence id after its routine's bots change", async () => {
    const h = harness();
    const routine = h.manager.create(base);
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.length).toBe(2);
    const laneB = occurrenceRoutineId(routine, routine.id, "bot-b");
    h.manager.update(routine.id, { botIds: null });
    const runs = new RoutineManager(h.options).listRuns();
    expect(runs.map((run) => [run.botId, occurrenceRow(run).routineId]).sort()).toEqual([["bot-a", routine.id], ["bot-b", laneB]]);
  });

  it("starts a bot at startup when only another bot's run is still unfinished", async () => {
    const h = harness();
    h.manager.create({ ...base, runOnStartup: true });
    h.setNow(START + 5 * 60_000); await h.manager.tick();
    await expect.poll(() => h.started.length).toBe(2);
    h.finish(h.started.find((start) => start.botId === "bot-a")!.threadId);
    h.setNow(START + 5 * 60_000 + 1_000);
    const again = new RoutineManager({ ...h.options, turnLive: () => true });
    again.start(); again.stop();
    const startup = again.listRuns().filter((run) => run.triggerSource === "startup");
    expect(startup.map((run) => run.botId)).toEqual(["bot-a"]);
  });
});
