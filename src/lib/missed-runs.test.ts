import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
import { track } from "@/lib/analytics";
import type { Routine, RoutineRun } from "@/lib/routines";
import { MISSED_RUNS_MIN_DOWN_MS, MISSED_RUNS_WINDOW_MS, missedRunsCount, needsThisComputer, reportMissedRuns } from "./missed-runs";

const NOW = Date.UTC(2026, 11, 14, 12), HOUR = 3_600_000, DAY = 24 * HOUR;
const OFF = "routines.server.part.computerOff";
const routine = (id: string, extra: Partial<Routine> = {}): Pick<Routine, "id" | "computer" | "target" | "runOn"> => ({ id, target: "bot", runOn: "maus", ...extra });
/** A missed row closed at `finishedAt` for occurrences from `firstAt`, as server/routine-catch-up.ts writes one. */
const missed = (extra: Partial<RoutineRun> = {}, finishedAt = NOW - DAY, firstAt = finishedAt - 3 * HOUR, count = 3): RoutineRun => ({
  id: `run-${Math.random()}`, routineId: "r1", routineName: "Brief", target: "bot", botId: "b1", runOn: "maus", scheduledFor: firstAt, status: "missed",
  manual: false, createdAt: finishedAt, finishedAt, errorCode: "routines.server.missedMany", errorParams: { count, why: OFF },
  skipped: { count, firstAt, lastAt: firstAt + 2 * HOUR }, ...extra,
});
const count = (runs: RoutineRun[], routines = [routine("r1")], bots: { id: string; computer?: string }[] = [{ id: "b1" }]) => missedRunsCount({ runs, routines, bots, now: NOW });

describe("missed runs the computer could not start", () => {
  it("sums each row's skipped count, and counts a row without one as one", () => {
    expect(count([missed()])).toBe(3);
    // The newest too late as well: one told row, no skipped count, its own scheduled time the start of the downtime.
    const told = missed({ skipped: undefined, errorCode: "routines.server.missedTooLate", errorParams: { why: OFF, hours: 12 } }, NOW - DAY, NOW - DAY - 13 * HOUR);
    expect(count([told])).toBe(1);
    expect(count([missed(), told, missed({}, NOW - 2 * DAY, NOW - 2 * DAY - 5 * HOUR, 7)])).toBe(11);
    expect(count([])).toBe(0);
  });

  it("only rows closed in the last 7 days", () => {
    expect(count([missed({}, NOW - MISSED_RUNS_WINDOW_MS)])).toBe(3);
    expect(count([missed({}, NOW - MISSED_RUNS_WINDOW_MS - 1)])).toBe(0);
    expect(count([missed({}, NOW - 6 * DAY), missed({}, NOW - 8 * DAY)])).toBe(3);
  });

  it("only after at least an hour down, measured from the first occurrence (or the row's own time) to when the row closed", () => {
    const at = NOW - DAY;
    expect(count([missed({}, at, at - MISSED_RUNS_MIN_DOWN_MS)])).toBe(3);
    expect(count([missed({}, at, at - MISSED_RUNS_MIN_DOWN_MS + 1)])).toBe(0);
    expect(count([missed({ skipped: undefined, scheduledFor: at - 59 * 60_000 }, at)])).toBe(0);
    expect(count([missed({ skipped: undefined, scheduledFor: at - 61 * 60_000 }, at)])).toBe(1);
  });

  it("only rows missed because this computer was asleep or the app was not running, and only missed rows", () => {
    expect(count([missed({ errorParams: { count: 3, why: "routines.server.part.cloudDown" } })])).toBe(0);
    expect(count([missed({ errorParams: { count: 3, why: "routines.server.part.heldUp" } })])).toBe(0);
    expect(count([missed({ errorParams: undefined })])).toBe(0);
    expect(count([missed({ status: "failed" })])).toBe(0);
    expect(count([missed({ status: "cancelled" })])).toBe(0);
    expect(count([missed({ finishedAt: undefined })])).toBe(0);
  });

  it("leaves out automations a Cloud could not run: kept on this computer or the Local VM, or whose bot works on one", () => {
    expect(count([missed()], [routine("r1", { computer: "local" })])).toBe(0);
    expect(count([missed()], [routine("r1", { computer: "vm" })])).toBe(0);
    expect(count([missed()], [routine("r1")], [{ id: "b1", computer: "local" }])).toBe(0);
    expect(count([missed()], [routine("r1")], [{ id: "b1", computer: "vm" }])).toBe(0);
    // Kept on the cloud computer or the browser: the routine's own choice decides before its bot's.
    expect(count([missed()], [routine("r1", { computer: "cloud" })], [{ id: "b1", computer: "local" }])).toBe(3);
    expect(count([missed()], [routine("r1", { computer: "browser" })])).toBe(3);
    // Auto, the cloud computer or none: a Cloud can run it.
    for (const computer of [undefined, "cloud", "browser", "off"]) expect(count([missed()], [routine("r1")], [{ id: "b1", computer }])).toBe(3);
    // A room's routine never keeps a computer (server/routine-computer.ts), so only its bot's counts.
    expect(count([missed({ target: "room-goal" })], [routine("r1", { target: "room-goal", computer: "local" })])).toBe(3);
    // A deleted routine: the row's own computer, as it started.
    expect(count([missed({ routineId: "gone", computer: "local" })])).toBe(0);
    expect(count([missed({ routineId: "gone" })])).toBe(3);
    // Only the rows of those automations go; the rest still count.
    expect(count([missed(), missed({ routineId: "r2", botId: "b2" })], [routine("r1"), routine("r2", { computer: "local" })], [{ id: "b1" }, { id: "b2" }])).toBe(3);
  });

  it("needsThisComputer follows the server's rule for a kept computer", () => {
    expect(needsThisComputer({ routineId: "r1", botId: "b1", target: "bot", runOn: "maus" }, [routine("r1", { runOn: "cloud", computer: "local" })], [])).toBe(false);
    expect(needsThisComputer({ routineId: "r1", botId: "b1", target: "bot", runOn: "maus" }, [routine("r1", { computer: "local" })], [])).toBe(true);
  });

  it("reports what happened to the line", () => {
    reportMissedRuns("shown");
    reportMissedRuns("clicked");
    reportMissedRuns("dismissed");
    expect(vi.mocked(track).mock.calls).toEqual([["missed_runs_line", { action: "shown" }], ["missed_runs_line", { action: "clicked" }], ["missed_runs_line", { action: "dismissed" }]]);
  });
});
