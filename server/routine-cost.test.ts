import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readRoutineUsage, routineCosts, routineCostSummary, runsPerMonth, runUsage } from "./routine-cost.ts";
import type { Routine } from "./routines.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { appendUsage, type UsageRow } from "./usage-ledger.ts";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const HOUR = 60 * 60_000;
const weekdays9am = { type: "cron", expression: "0 9 * * 1-5", timeZone: "UTC" } as const;

const row = (extra: Partial<UsageRow> = {}): UsageRow => ({
  at: "2026-11-30T09:01:00Z", botId: "scout", botName: "Scout", threadId: "t", instanceId: "claude", driverKind: "claudeAgent",
  model: "claude-sonnet-5-5", input: 1_000, cachedInput: 400, output: 200, costUsd: 0.1,
  trigger: { kind: "routine", routineId: "brief", label: "Morning brief", runId: "run-1" }, ...extra,
});

type Projected = Pick<Routine, "id" | "botId" | "botIds" | "enabled" | "schedule" | "checks" | "script">;
const routine = (extra: Partial<Projected> = {}): Projected => ({ id: "brief", botId: "scout", enabled: true, schedule: weekdays9am, ...extra });

it("includes a completed run whose ledger write is still pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-cost-"));
  try {
    const pending = appendUsage(dir, row());
    const rows = await readRoutineUsage(dir, NOW, []);
    expect(await pending).toBe(true);
    expect(runUsage(rows).get("run-1")?.costUsd).toBe(0.1);
  } finally {
    await removeTempDir(dir);
  }
});

describe("runUsage", () => {
  it("adds up every turn of a run, counting fresh input plus output like the caps do", () => {
    const runs = runUsage([
      row(),
      row({ input: 500, cachedInput: 0, output: 100, costUsd: 0.05 }),
      row({ trigger: { kind: "routine", routineId: "brief", runId: "run-2" }, costUsd: null }),
    ]);
    expect(runs.get("run-1")).toEqual({ routineId: "brief", tokens: 800 + 600, costUsd: expect.closeTo(0.15, 10) });
    expect(runs.get("run-2")).toEqual({ routineId: "brief", tokens: 800, costUsd: null });
  });

  it("leaves out turns that are not a routine run's", () => {
    const runs = runUsage([
      row({ trigger: { kind: "owner" } }),
      row({ trigger: { kind: "routine", routineId: "brief" } }),
      row({ trigger: { kind: "routine", routineId: "private", label: "Private routine" } }),
    ]);
    expect(runs.size).toBe(0);
  });
});

describe("runsPerMonth", () => {
  it("counts the schedule's runs in the next 30 days", () => {
    expect(runsPerMonth(routine(), NOW)).toBe(22);
    expect(runsPerMonth(routine({ schedule: { type: "interval", everyMinutes: 60, anchorAt: NOW } }), NOW)).toBe(30 * 24);
  });

  it("counts every run of a busy schedule", () => {
    const cron = (expression: string, timeZone = "UTC", now = NOW) => runsPerMonth(routine({ schedule: { type: "cron", expression, timeZone } }), now);
    expect(cron("* * * * *")).toBe(30 * 24 * 60);
    expect(cron("* * * * *", "Asia/Kolkata", NOW + 12_345)).toBe(30 * 24 * 60);
    expect(cron("* 9-17 * * 1-5")).toBe(22 * 9 * 60);
    expect(cron("*/5 * 1 * *", "UTC", NOW + HOUR)).toBe(23 * 12 - 1);
    // Tuesday 9:30: 30 minutes of the first hour are gone, and the window ends on a Thursday at 9:30.
    expect(cron("* 9-17 * * 1-5", "UTC", NOW + 9.5 * HOUR)).toBe(22 * 9 * 60);
    expect(runsPerMonth(routine({ schedule: { type: "interval", everyMinutes: 5, anchorAt: NOW } }), NOW)).toBe(30 * 24 * 12);
  });

  it("counts a run for each bot a routine runs for", () => {
    expect(runsPerMonth(routine({ botIds: ["scout", "writer"] }), NOW)).toBe(44);
  });

  it("stops at the end an interval schedule was given", () => {
    expect(runsPerMonth(routine({ schedule: { type: "interval", everyMinutes: 60, anchorAt: NOW, endsAt: NOW + 10 * HOUR } }), NOW)).toBe(10);
  });

  it("counts a busy interval only on its days, in its hours and until its end", () => {
    const every = (extra: object) => runsPerMonth(routine({ schedule: { type: "interval", everyMinutes: 60, anchorAt: NOW, ...extra } }), NOW);
    expect(every({ endsAt: NOW + 240 * HOUR })).toBe(240);
    expect(every({ everyMinutes: 5, endsAt: NOW + 24 * HOUR })).toBe(288);
    const ticks = Array.from({ length: 30 * 288 }, (_, index) => new Date(NOW + (index + 1) * 5 * 60_000));
    expect(every({ everyMinutes: 5, weekdays: [1] })).toBe(ticks.filter((at) => at.getDay() === 1).length);
    expect(every({ everyMinutes: 5, window: { start: "09:00", end: "17:00" } })).toBe(30 * 8 * 12);
  });

  it("projects nothing for a routine with no steady cadence", () => {
    expect(runsPerMonth(routine({ enabled: false }), NOW)).toBeNull();
    expect(runsPerMonth(routine({ schedule: { type: "once", at: NOW + HOUR } }), NOW)).toBeNull();
    expect(runsPerMonth(routine({ schedule: { type: "limit_reset", engine: "claude", repeat: "once", at: null } as never }), NOW)).toBeNull();
    expect(runsPerMonth(routine({ checks: [{} as never] }), NOW)).toBeNull();
    expect(runsPerMonth(routine({ script: {} as never }), NOW)).toBeNull();
  });
});

describe("routineCostSummary", () => {
  it("is nothing until a run has a price", () => {
    expect(routineCostSummary(routine(), [], NOW)).toBeNull();
    expect(routineCostSummary(routine(), [{ tokens: 900, costUsd: null }], NOW)).toBeNull();
  });

  it("averages the priced runs and projects the month from the schedule", () => {
    const summary = routineCostSummary(routine(), [{ tokens: 1, costUsd: 0.1 }, { tokens: 1, costUsd: 0.3 }, { tokens: 1, costUsd: null }], NOW);
    expect(summary).toEqual({ runs: 2, perRunUsd: expect.closeTo(0.2, 10), monthlyUsd: expect.closeTo(4.4, 10) });
  });

  it("keeps the average but projects nothing for a routine started by hand only", () => {
    expect(routineCostSummary(routine({ schedule: { type: "once", at: NOW - HOUR } }), [{ tokens: 1, costUsd: 0.5 }], NOW)).toEqual({ runs: 1, perRunUsd: 0.5 });
    expect(routineCostSummary(routine({ enabled: false }), [{ tokens: 1, costUsd: 0.5 }], NOW)).toEqual({ runs: 1, perRunUsd: 0.5 });
  });

  it("warns when the projection passes the server's monthly dollar cap", () => {
    const runs = [{ tokens: 1, costUsd: 0.2 }];
    expect(routineCostSummary(routine(), runs, NOW, { saved: { server: { monthlyUsd: 4 } }, env: {} })?.overCap).toBe(true);
    expect(routineCostSummary(routine(), runs, NOW, { saved: { server: { monthlyUsd: 5 } }, env: {} })?.overCap).toBeUndefined();
    expect(routineCostSummary(routine(), runs, NOW, { saved: { server: { dailyUsd: 0.1, monthlyTokens: 10 } }, env: {} })?.overCap).toBeUndefined();
    expect(routineCostSummary(routine(), runs, NOW, { saved: undefined, env: { OMB_USAGE_CAP_MONTHLY_USD: "1" } })?.overCap).toBe(true);
  });

  it("weighs a bot's own cap against that bot's share of the runs", () => {
    const runs = [{ tokens: 1, costUsd: 0.2 }];
    expect(routineCostSummary(routine(), runs, NOW, { saved: { bots: { scout: { monthlyUsd: 4 } } }, env: {} })?.overCap).toBe(true);
    expect(routineCostSummary(routine(), runs, NOW, { saved: { bots: { other: { monthlyUsd: 1 } } }, env: {} })?.overCap).toBeUndefined();
    const lanes = routine({ botIds: ["scout", "writer"] });
    expect(routineCostSummary(lanes, runs, NOW, { saved: { bots: { scout: { monthlyUsd: 4.5 } } }, env: {} })?.overCap).toBeUndefined();
    expect(routineCostSummary(lanes, runs, NOW, { saved: { bots: { scout: { monthlyUsd: 4 } } }, env: {} })?.overCap).toBe(true);
  });

  it("never warns without caps, as for someone who is not the owner", () => {
    expect(routineCostSummary(routine(), [{ tokens: 1, costUsd: 100 }], NOW)?.overCap).toBeUndefined();
  });
});

describe("routineCosts", () => {
  it("gives each listed routine its runs and its summary, and nothing for routines it was not asked about", () => {
    const costs = routineCosts([
      row(),
      row({ trigger: { kind: "routine", routineId: "brief", runId: "run-2" }, costUsd: 0.3 }),
      row({ trigger: { kind: "routine", routineId: "hidden", runId: "run-3" } }),
      row({ trigger: { kind: "routine", routineId: "brief", runId: "run-4" }, input: 0, cachedInput: 0, output: 0, costUsd: null }),
    ], [routine(), routine({ id: "fresh" })], NOW);
    expect(costs.runs).toEqual({ "run-1": { tokens: 800, costUsd: 0.1 }, "run-2": { tokens: 800, costUsd: 0.3 } });
    expect(costs.routines).toEqual({ brief: { runs: 2, perRunUsd: expect.closeTo(0.2, 10), monthlyUsd: expect.closeTo(4.4, 10) } });
  });

  it("gives a kept run older than 30 days its usage, and leaves it out of the average", async () => {
    const dir = mkdtempSync(join(tmpdir(), "routine-cost-"));
    try {
      const old = NOW - 31 * 24 * HOUR;
      await appendUsage(dir, row());
      await appendUsage(dir, row({ at: new Date(old + HOUR).toISOString(), trigger: { kind: "routine", routineId: "brief", runId: "old" }, costUsd: 9 }));
      const costs = async (kept: { scheduledFor: number }[]) => routineCosts(await readRoutineUsage(dir, NOW, kept), [routine()], NOW);
      expect((await costs([])).runs.old).toBeUndefined();
      const kept = await costs([{ scheduledFor: old }]);
      expect(kept.runs.old).toEqual({ tokens: 800, costUsd: 9 });
      expect(kept.routines.brief).toMatchObject({ runs: 1, perRunUsd: 0.1 });
    } finally {
      await removeTempDir(dir);
    }
  });
});
