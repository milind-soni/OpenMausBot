import { describe, expect, it } from "vitest";
import { CHECK_WAKE_MS, nextDueOf, schedulerDueOf, wakeHoldOf } from "./routine-due.ts";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 9, 24, 9, 0);
const watch = (fields: Record<string, unknown> = {}) =>
  ({ enabled: true, nextRunAt: NOW + 10 * MINUTE, checks: ["calendar", "mail", "runs"] as const, ...fields }) as Parameters<typeof nextDueOf>[0][number];

describe("nextDueOf: a Cloud home wakes for its checks at least hourly", () => {
  it("is null with no routines, or none with checks or a next run", () => {
    expect(nextDueOf([], [], NOW)).toBeNull();
    expect(nextDueOf([{ enabled: true, nextRunAt: null }], [], NOW)).toBeNull();
    expect(nextDueOf([watch({ nextRunAt: null })], [], NOW)).toBeNull();
  });

  it("an hour after the last check", () => {
    expect(nextDueOf([watch({ checkedAt: NOW - 20 * MINUTE })], [], NOW)).toBe(NOW + 40 * MINUTE);
  });

  it("an hour from now for a routine checked just now or never", () => {
    expect(nextDueOf([watch({ checkedAt: NOW })], [], NOW)).toBe(NOW + CHECK_WAKE_MS);
    expect(nextDueOf([watch()], [], NOW)).toBe(NOW + CHECK_WAKE_MS);
  });

  it("a sooner meeting prep wins", () => {
    expect(nextDueOf([watch({ checkedAt: NOW, wakeAt: NOW + 25 * MINUTE })], [], NOW)).toBe(NOW + 25 * MINUTE);
    expect(nextDueOf([watch({ checkedAt: NOW, wakeAt: NOW + 3 * 60 * MINUTE })], [], NOW)).toBe(NOW + CHECK_WAKE_MS);
  });

  it("ignores paused routines", () => {
    expect(nextDueOf([watch({ enabled: false, checkedAt: NOW })], [], NOW)).toBeNull();
  });

  it("never before the routine's next check", () => {
    expect(nextDueOf([watch({ checkedAt: NOW, nextRunAt: NOW + 3 * 60 * MINUTE })], [], NOW)).toBe(NOW + 3 * 60 * MINUTE);
  });

  it("stays due while an overdue check waits for the scheduler", () => {
    expect(nextDueOf([watch({ checkedAt: NOW - 2 * CHECK_WAKE_MS, nextRunAt: NOW - 5 * MINUTE })], [], NOW)).toBe(NOW - 5 * MINUTE);
  });

  it("a check that ran without a checked time tries again an hour later, never holding the home awake", () => {
    expect(nextDueOf([watch({ checkedAt: NOW - 3 * CHECK_WAKE_MS, nextRunAt: NOW + 14 * MINUTE })], [], NOW)).toBe(NOW + CHECK_WAKE_MS);
  });
});

describe("nextDueOf: only while something its checks read can change asleep", () => {
  type Ended = Parameters<typeof nextDueOf>[1][number];
  const ended = (fields: Partial<Ended>) => ({ status: "completed", routineId: "other", finishedAt: NOW - 5 * MINUTE, ...fields }) as Ended;
  const nothing = () => false;
  const owned = (fields: Record<string, unknown> = {}) => watch({ id: "watch", createdAt: NOW - 24 * CHECK_WAKE_MS, checkedAt: NOW - 20 * MINUTE, ...fields });

  it("with nothing to read, only a meeting prep wakes the home, on time", () => {
    expect(nextDueOf([owned()], [], NOW, nothing)).toBeNull();
    expect(nextDueOf([owned({ checkedAt: undefined })], [], NOW, nothing)).toBeNull();
    expect(nextDueOf([owned({ wakeAt: NOW + 25 * MINUTE })], [], NOW, nothing)).toBe(NOW + 25 * MINUTE);
    expect(nextDueOf([owned({ wakeAt: NOW + 3 * 60 * MINUTE })], [], NOW, nothing)).toBe(NOW + 3 * 60 * MINUTE);
  });

  it("with mail or calendar to read, hourly as before", () => {
    expect(nextDueOf([owned()], [], NOW, () => true)).toBe(NOW + 40 * MINUTE);
    expect(nextDueOf([owned({ checks: ["calendar"] })], [], NOW, (routine) => routine.checks?.includes("calendar") === true)).toBe(NOW + 40 * MINUTE);
  });

  it("a runs check wakes once for another routine's run that ended since its last check, and never for its own or an older one", () => {
    const runsOnly = owned({ checks: ["runs"] });
    expect(nextDueOf([runsOnly], [ended({})], NOW, nothing)).toBe(NOW + 40 * MINUTE);
    expect(nextDueOf([runsOnly], [ended({ status: "missed" })], NOW, nothing)).toBe(NOW + 40 * MINUTE);
    expect(nextDueOf([runsOnly], [ended({ routineId: "watch" })], NOW, nothing)).toBeNull();
    expect(nextDueOf([runsOnly], [ended({ finishedAt: NOW - 30 * MINUTE })], NOW, nothing)).toBeNull();
    expect(nextDueOf([runsOnly], [ended({ status: "running", finishedAt: undefined })], NOW, nothing)).toBeNull();
    expect(nextDueOf([owned({ checks: ["runs"], checkedAt: NOW })], [ended({})], NOW, nothing)).toBeNull();
    expect(nextDueOf([owned({ checks: ["calendar", "mail"] })], [ended({})], NOW, nothing)).toBeNull();
  });

  it("leaves scheduled routines and queued retries as they were", () => {
    const scheduled = { id: "daily", enabled: true, nextRunAt: NOW + 7 * CHECK_WAKE_MS };
    expect(nextDueOf([owned(), scheduled], [], NOW, nothing)).toBe(NOW + 7 * CHECK_WAKE_MS);
    expect(nextDueOf([owned()], [{ status: "queued", retryAt: NOW + 2 * CHECK_WAKE_MS }], NOW, nothing)).toBe(NOW + 2 * CHECK_WAKE_MS);
  });
});

describe("wakeHoldOf: the desktop", () => {
  it("is held only for a meeting prep, never for the hourly check", () => {
    const horizon = 2 * CHECK_WAKE_MS;
    expect(wakeHoldOf([watch({ checkedAt: NOW - 2 * CHECK_WAKE_MS })], [], NOW, horizon)).toEqual({ hold: false });
    expect(wakeHoldOf([watch({ checkedAt: NOW, wakeAt: NOW + 25 * MINUTE })], [], NOW, horizon)).toEqual({ hold: true, reason: "due", at: NOW + 25 * MINUTE });
  });
});

describe("schedulerDueOf: when this process's scheduler next has work", () => {
  type Run = Parameters<typeof schedulerDueOf>[1][number];
  const run = (fields: Partial<Run>) => ({ status: "running", ...fields }) as Run;

  it("is null with nothing enabled, queued or started", () => {
    expect(schedulerDueOf([], [], NOW, NOW)).toBeNull();
    expect(schedulerDueOf([{ enabled: false, nextRunAt: NOW }], [run({ status: "completed" }), run({ status: "failed", startedAt: NOW })], NOW, NOW)).toBeNull();
  });

  it("the next run, a check no sooner than checks may start, and a check's meeting wake", () => {
    expect(schedulerDueOf([{ enabled: true, nextRunAt: NOW + 5 * MINUTE }, { enabled: true, nextRunAt: NOW + 3 * MINUTE }], [], NOW, NOW)).toBe(NOW + 3 * MINUTE);
    expect(schedulerDueOf([watch({ nextRunAt: NOW - MINUTE })], [], NOW, NOW + 2 * MINUTE)).toBe(NOW + 2 * MINUTE);
    expect(schedulerDueOf([watch({ wakeAt: NOW + MINUTE })], [], NOW, NOW)).toBe(NOW + MINUTE);
    expect(schedulerDueOf([{ enabled: true, nextRunAt: null, wakeAt: NOW + MINUTE }], [], NOW, NOW)).toBeNull();
  });

  it("leaves out routines whose target is gone", () => {
    const gone = { enabled: true, nextRunAt: NOW - MINUTE, botId: "gone" };
    expect(schedulerDueOf([gone, { enabled: true, nextRunAt: NOW + MINUTE, botId: "here" }], [], NOW, NOW, (routine) => routine.botId === "gone")).toBe(NOW + MINUTE);
  });

  it("a queued run now or at its retry, and a started run when its active time reaches the limit", () => {
    expect(schedulerDueOf([], [run({ status: "queued" })], NOW, NOW)).toBe(NOW);
    expect(schedulerDueOf([], [run({ status: "queued", retryAt: NOW + MINUTE })], NOW, NOW)).toBe(NOW + MINUTE);
    expect(schedulerDueOf([], [run({ startedAt: NOW - 10 * MINUTE, timeoutMinutes: 30 })], NOW, NOW)).toBe(NOW + 20 * MINUTE);
    expect(schedulerDueOf([], [run({ status: "waiting", startedAt: NOW - 10 * MINUTE, waitedMs: 5 * MINUTE, timeoutMinutes: 30 })], NOW, NOW)).toBe(NOW + 25 * MINUTE);
    expect(schedulerDueOf([], [run({ startedAt: NOW - 40 * MINUTE, timeoutMinutes: 30 })], NOW, NOW)).toBe(NOW);
    // Under the default limit the scheduler comes back each minute to count the run's work, sooner when less is left.
    expect(schedulerDueOf([], [run({ startedAt: NOW - 10 * MINUTE, target: "bot" })], NOW, NOW)).toBe(NOW + MINUTE);
    expect(schedulerDueOf([], [run({ startedAt: NOW - 400 * MINUTE, workedMs: 180 * MINUTE - 20_000, target: "bot" })], NOW, NOW)).toBe(NOW + 20_000);
    expect(schedulerDueOf([], [run({ startedAt: NOW - 400 * MINUTE, workedMs: 180 * MINUTE - 20_000, target: "room-goal" })], NOW, NOW)).toBe(NOW + MINUTE);
    expect(schedulerDueOf([], [run({ status: "waiting", startedAt: NOW - 400 * MINUTE })], NOW, NOW)).toBeNull();
    expect(schedulerDueOf([], [run({ status: "waiting", startedAt: NOW - 10 * MINUTE, timeoutMinutes: 30, asked: { approval: true, subject: "to run it", since: NOW - MINUTE } })], NOW, NOW)).toBeNull();
  });
});
