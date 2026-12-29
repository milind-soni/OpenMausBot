import { describe, expect, it } from "vitest";

import type { Automation } from "@/lib/automations";
import type { RoutineRun } from "@/lib/routines";
import { matchingSteps, runStates } from "./canvas-graph";
import { stepTexts } from "./canvas-steps";

const automation = (patch: Partial<Automation>): Automation => ({
  id: "r1", kind: "schedule", name: "Morning brief", botId: "b1", instructions: "Find news about AI", enabled: true, runs: [],
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
  ...patch,
} as Automation);

const run = (patch: Partial<RoutineRun>): RoutineRun => ({
  id: "run-1", routineId: "r1", routineName: "Morning brief", target: "bot", botId: "b1", runOn: "maus",
  scheduledFor: 1, status: "completed", manual: false, createdAt: 1, ...patch,
});

function texts(one: Automation, shown: RoutineRun | undefined) {
  return stepTexts({ automation: one, bot: undefined, instances: [], resultPlace: "Same thread as last time", run: shown, states: runStates(shown) });
}

describe("the words a canvas search reads", () => {
  it("finds a step by the state word it shows", () => {
    const done = run({ output: "Three stories today" });
    expect(matchingSteps("done", texts(automation({}), done))).toEqual(["trigger", "bot", "result"]);
    expect(matchingSteps("stories", texts(automation({}), done))).toEqual(["bot"]);
  });

  it("does not find a schedule's trigger by the automation's name, which that step does not show", () => {
    expect(matchingSteps("morning brief", texts(automation({}), undefined))).toEqual([]);
  });

  it("finds the bot's step by any part of the reply it shows, and by nothing it hides", () => {
    const reply = run({ output: "Summary\n\n**Zebra** figures" });
    expect(matchingSteps("zebra figures", texts(automation({}), reply))).toEqual(["bot"]);
    expect(matchingSteps("zebra", texts(automation({}), { ...reply, status: "failed", partial: true, error: "One source was down" }))).toEqual(["bot"]);
    expect(matchingSteps("zebra", texts(automation({}), { ...reply, report: { state: "quiet" } }))).toEqual([]);
  });

  it("reads a scripted schedule's last check on its trigger", () => {
    const scripted = automation({ script: { code: "return 1", uses: [] } as never, scriptRun: { at: 1, outcome: "failed", failures: 2 } as never });
    expect(matchingSteps("script", texts(scripted, undefined))).toEqual(["trigger"]);
    expect(matchingSteps("script", texts(automation({}), undefined))).toEqual([]);
  });

  it("finds the results step by where its results go", () => {
    expect(matchingSteps("last time", texts(automation({}), undefined))).toEqual(["result"]);
  });
});
