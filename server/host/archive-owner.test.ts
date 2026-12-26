import { expect, it } from "vitest";

import { archiveOwner } from "./archive-owner.ts";

const turn = { threadId: "source", generation: "g", botId: "bot" };
const request = { generation: "g", generations: new Set(["g"]), automationRunId: "run" };
const run = { id: "run", threadId: "source", botId: "bot", routineId: "daily", status: "running", manual: false, triggerSource: "schedule", createdAt: 20 } as const;
const routine = { id: "daily", updatedAt: 10 };

it("requires the same recorded writer and sole author for the current scheduled turn", () => {
  expect(archiveOwner(turn, request, run, routine, "ada", "ada")).toBe("ada");
  expect(archiveOwner(turn, request, run, routine, "ada", "bob")).toBeUndefined();
  expect(archiveOwner(turn, request, run, routine, undefined, "ada")).toBeUndefined();
  expect(archiveOwner(turn, request, run, routine, "ada", null)).toBeUndefined();
});

it("does not apply an edit or another turn to a queued run", () => {
  for (const updatedAt of [20, 21]) expect(archiveOwner(turn, request, run, { ...routine, updatedAt }, "bob", "bob")).toBeUndefined();
  for (const change of [{ stopped: true }, { generation: "other" }, { generations: new Set<string>() }, { automationRunId: "other" }, { personLine: true as const }]) {
    expect(archiveOwner(turn, { ...request, ...change }, run, routine, "ada", "ada")).toBeUndefined();
  }
});

it("rejects manual, outside, stale and mixed runs", () => {
  for (const change of [{ manual: true }, { triggerSource: "api" }, { triggerSource: "webhook" }, { scriptArgsProvided: true }, { status: "completed" }, { threadId: "elsewhere" }, { botId: "another" }] as const) {
    expect(archiveOwner(turn, request, { ...run, ...change }, routine, "ada", "ada")).toBeUndefined();
  }
});

it("accepts the scheduler's recorded revision but rejects a later edit", () => {
  const scheduled = { ...run, routineRevision: 21 };
  expect(archiveOwner(turn, request, scheduled, { ...routine, updatedAt: 21 }, "ada", "ada")).toBe("ada");
  expect(archiveOwner(turn, request, scheduled, { ...routine, updatedAt: 22 }, "bob", "bob")).toBeUndefined();
});
