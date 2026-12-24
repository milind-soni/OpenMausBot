import { describe, expect, it } from "vitest";

import type { RoutineRun } from "@/lib/routines";
import { panelRuns } from "./panel-runs";

const run = (id: string, over: Partial<RoutineRun> = {}): RoutineRun => ({
  id, routineId: "r", routineName: "Job", target: "bot", botId: "a", runOn: "maus", scheduledFor: 1, createdAt: 1, status: "completed", manual: false, ...over,
});
const runs = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"].map((id) => run(id));

describe("the runs an automation's panel shows", () => {
  it("shows the newest five", () => {
    expect(panelRuns(runs, new Set()).map((one) => one.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
  });

  it("keeps failures the person has not seen", () => {
    const withMissed = [...runs.slice(0, 6), run("old-miss", { status: "missed" })];
    expect(panelRuns(withMissed, new Set()).map((one) => one.id)).toContain("old-miss");
  });

  it("includes the run that was opened from the history, even when it is older than five", () => {
    expect(panelRuns(runs, new Set(), "r7").map((one) => one.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "r7"]);
    expect(panelRuns(runs, new Set(), "gone").length).toBe(5);
  });
});
