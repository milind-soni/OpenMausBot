// A routine's own daily cap on the AI runs its checks start (maxAiRunsPerDay): honored by the pacing rules,
// cleaned on input, and dropped to undefined by the load.
import { describe, expect, it } from "vitest";

import { checkHold, checkRunsLeft, loadCheckRunTimes, recordCheckRun } from "./routine-check-pacing.ts";
import { cleanMaxAiRunsPerDay, loadMaxAiRunsPerDay } from "./routine-attachments.ts";
import { sanitizeInput } from "./routine-input.ts";
import { eventReady } from "./routine-events.ts";
import type { Routine, RoutineRun } from "./routines.ts";

const NOW = Date.parse("2026-12-21T10:00:00Z");

const run = (id: string, createdAt: number): RoutineRun => ({
  id, routineId: "r1", routineName: "Watch", status: "ok", triggerSource: "schedule", createdAt, endedAt: createdAt,
} as unknown as RoutineRun);

const countedRun = (createdAt: number): RoutineRun => ({ ...run(`run-${createdAt}`, createdAt), checkKey: "script-1" });

describe("checkRunsLeft", () => {
  it("uses the routine's own cap when it has one, the default when not", () => {
    const runs = [countedRun(NOW - 1_000), countedRun(NOW - 2_000)];
    expect(checkRunsLeft(runs, { id: "r1", maxAiRunsPerDay: 5 }, NOW)).toBe(3);
    expect(checkRunsLeft(runs, { id: "r1" }, NOW)).toBe(24 - 2);
  });

  it("ignores runs of other routines, manual runs, and runs older than a day", () => {
    const runs: RoutineRun[] = [countedRun(NOW - 25 * 60 * 60_000), { ...countedRun(NOW - 1_000), checkKey: undefined }, { ...run("m", NOW - 2_000), manual: true }];
    expect(checkRunsLeft(runs, { id: "r1", maxAiRunsPerDay: 1 }, NOW)).toBe(1);
  });

  it("counts from the routine's ledger when it has one, so evicted run rows never restore allowance", () => {
    const runs = [countedRun(NOW - 1_000)];
    expect(checkRunsLeft(runs, { id: "r1", maxAiRunsPerDay: 1, checkRunTimes: [NOW - 1_000, NOW - 2_000] }, NOW)).toBe(0);
  });

  it("falls back to the run rows while no ledger has been recorded yet", () => {
    expect(checkRunsLeft([], { id: "r1", maxAiRunsPerDay: 1, checkRunTimes: undefined }, NOW)).toBe(1);
  });
});

describe("recordCheckRun", () => {
  it("seeds the first grant once, excluding manual and unrelated runs", () => {
    const history = Array.from({ length: 23 }, (_, i) => countedRun(NOW - 100 - i));
    history.push({ ...countedRun(NOW - 1), manual: true }, { ...countedRun(NOW - 2), routineId: "other" });
    const routine = { id: "r1", checkRunTimes: undefined };
    const checkRunTimes = recordCheckRun(routine, NOW, history);
    expect(checkRunTimes).toHaveLength(24);
    expect(checkRunsLeft([], { ...routine, checkRunTimes }, NOW)).toBe(0);
    expect(checkRunsLeft([], { ...routine, checkRunTimes }, NOW + 86_400_000)).toBe(24);
  });

  it("ignores a corrupt ledger without failing the entire routine store", () => {
    expect(loadCheckRunTimes({}, NOW)).toBeUndefined();
    expect(loadCheckRunTimes([NOW, null, "bad", NOW + 5], NOW)).toEqual([NOW]);
  });

  it("holds an event at its configured cap even after history eviction", () => {
    const queued = { ...run("event", NOW), status: "queued" as const };
    const routine = { id: "r1", maxAiRunsPerDay: 1, checkRunTimes: [NOW - 1] } as Routine;
    expect(eventReady(queued, routine, [queued], new Set(), NOW)).toBe(false);
    expect(eventReady(queued, routine, [queued], new Set(), NOW + 86_400_000)).toBe(true);
  });

  it("records now and drops entries older than a day", () => {
    const times = recordCheckRun({ id: "r1", checkRunTimes: [NOW - 2_000, NOW - 25 * 60 * 60_000] }, NOW, []);
    expect(times).toEqual([NOW - 2_000, NOW]);
  });

  it("drops junk entries and starts from nothing", () => {
    expect(recordCheckRun({ id: "r1", checkRunTimes: ["x", null] as unknown as number[] }, NOW, [])).toEqual([NOW]);
    expect(recordCheckRun({ id: "r1" }, NOW, [])).toEqual([NOW]);
  });

  it("never outgrows the day's biggest cap", () => {
    const times = recordCheckRun({ id: "r1", checkRunTimes: Array.from({ length: 1_500 }, (_, i) => NOW - 1_000 - i) }, NOW, []);
    expect(times.length).toBe(1_440);
  });
});

describe("checkHold", () => {
  it("exempts only manual requests, not automatic startup checks, from the cap", () => {
    const routine = { id: "r1", maxAiRunsPerDay: 1, checkRunTimes: [NOW - 1] };
    const queued = { ...run("queued", NOW), status: "queued" as const, manual: false, triggerSource: "startup" as const };
    expect(checkHold([queued], routine, NOW, queued.id)).toBe("capped");
    expect(checkHold([{ ...queued, manual: true, triggerSource: "manual" }], routine, NOW, queued.id)).toBeUndefined();
  });

  it("caps at the routine's own daily limit", () => {
    const runs = [countedRun(NOW - 1_000), countedRun(NOW - 2_000)];
    expect(checkHold(runs, { id: "r1", maxAiRunsPerDay: 2 }, NOW)).toBe("capped");
    expect(checkHold(runs, { id: "r1", maxAiRunsPerDay: 48 }, NOW)).toBeUndefined();
  });
});

describe("cleanMaxAiRunsPerDay", () => {
  it("keeps whole numbers from 1 to 1,440 and drops null", () => {
    expect(cleanMaxAiRunsPerDay(48)).toBe(48);
    expect(cleanMaxAiRunsPerDay(1)).toBe(1);
    expect(cleanMaxAiRunsPerDay(null)).toBeUndefined();
    expect(cleanMaxAiRunsPerDay(undefined)).toBeUndefined();
    expect(() => cleanMaxAiRunsPerDay(0)).toThrow();
    expect(() => cleanMaxAiRunsPerDay(1_441)).toThrow();
    expect(() => cleanMaxAiRunsPerDay(24.5)).toThrow();
    expect(() => cleanMaxAiRunsPerDay("48")).toThrow();
  });

  it("reads a bad saved value back as absent", () => {
    expect(loadMaxAiRunsPerDay(0)).toBeUndefined();
    expect(loadMaxAiRunsPerDay(96)).toBe(96);
  });
});

describe("sanitizeInput", () => {
  const base = { name: "Watch", prompt: "Keep an eye on my day.", botId: "chief", schedule: { type: "interval" as const, everyMinutes: 15, anchorAt: NOW } };

  it("keeps a routine's daily AI run cap", () => {
    expect(sanitizeInput({ ...base, maxAiRunsPerDay: 96 } as never, NOW).maxAiRunsPerDay).toBe(96);
    expect(sanitizeInput({ ...base } as never, NOW).maxAiRunsPerDay).toBeUndefined();
  });

  it("refuses a cap outside 1 to 1,440", () => {
    expect(() => sanitizeInput({ ...base, maxAiRunsPerDay: 0 } as never, NOW)).toThrow("AI runs per day");
    expect(() => sanitizeInput({ ...base, maxAiRunsPerDay: 5_000 } as never, NOW)).toThrow("AI runs per day");
  });
});
