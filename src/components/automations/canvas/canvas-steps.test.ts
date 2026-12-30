import { describe, expect, it } from "vitest";

import type { AppTrigger } from "@/lib/app-triggers";
import type { Automation } from "@/lib/automations";
import type { RoutineRun } from "@/lib/routines";
import { matchingSteps, runStates } from "./canvas-graph";
import { resultPlace, stepTexts } from "./canvas-steps";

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

  it("finds the trigger by the date it shows: the shown run's, or the next one's before any run", () => {
    const day = (offset: number) => { const at = new Date(); at.setDate(at.getDate() + offset); return at.getTime(); };
    const planned = automation({ nextRunAt: day(1) });
    expect(matchingSteps("yesterday", texts(planned, run({ startedAt: day(-1) })))).toEqual(["trigger"]);
    expect(matchingSteps("tomorrow", texts(planned, undefined))).toEqual(["trigger"]);
    expect(matchingSteps("tomorrow", texts(planned, run({ startedAt: day(-1) })))).toEqual([]);
  });

  it("finds no words of a run on the bot's step before the run reached the bot", () => {
    expect(matchingSteps("running", texts(automation({}), run({ status: "running" })))).toEqual(["bot"]);
    expect(matchingSteps("running", texts(automation({}), run({ status: "queued" })))).toEqual([]);
    expect(matchingSteps("asleep", texts(automation({}), run({ status: "missed", error: "The computer was asleep" })))).toEqual([]);
  });

  it("finds nothing new on the step that shows it: the trigger after a check alone, else the bot and its results", () => {
    expect(matchingSteps("nothing new", texts(automation({}), run({ report: { state: "quiet" } })))).toEqual(["trigger"]);
    expect(matchingSteps("nothing new", texts(automation({}), run({ threadId: "work", report: { state: "quiet" } })))).toEqual(["bot", "result"]);
  });

  it("finds a run that posted in another chat by those words, never as nothing new", () => {
    const posted = texts(automation({}), run({ threadId: "work", report: { state: "quiet", postedElsewhere: true } }));
    expect(matchingSteps("posted in another chat", posted)).toEqual(["bot", "result"]);
    expect(matchingSteps("nothing new", posted)).toEqual([]);
  });
});

describe("where the next results go", () => {
  const chats = [["chosen", "Orders"], ["last", "Invoices"], ["posts", "Updates"]].map(([threadId, title]) => ({ threadId, title }));
  const bot = { tasks: [...chats, { threadId: "archived", title: "Old orders", archivedAt: 1 }] } as never;
  const appTrigger = (patch: Partial<AppTrigger>) => automation({ kind: "app", appTrigger: patch as AppTrigger });

  it("names the chat a person chose for an app's events before the one it last reported to", () => {
    expect(resultPlace(appTrigger({ preferredThreadId: "chosen", lastReportedThreadId: "last" }), { bot })).toBe("Orders");
    expect(resultPlace(appTrigger({ lastReportedThreadId: "last" }), { bot })).toBe("Invoices");
  });

  it("reads a webhook's chats in the same order, then the one its messages are posted to", () => {
    const webhook = { preferredThreadId: "chosen", lastReportedThreadId: "last", resultsThreadId: "posts" };
    const hook = automation({ kind: "webhook" });
    expect(resultPlace(hook, { bot, webhook })).toBe("Orders");
    expect(resultPlace(hook, { bot, webhook: { ...webhook, preferredThreadId: undefined } })).toBe("Invoices");
    expect(resultPlace(hook, { bot, webhook: { resultsThreadId: "posts" } })).toBe("Updates");
  });

  it("names the brief, a routine's own chat, or the chat of last time when it has none", () => {
    expect(resultPlace(automation({}), { bot, routine: { deliver: "brief", resultsThreadId: "chosen" } })).toBe("The brief");
    expect(resultPlace(automation({}), { bot, routine: { resultsThreadId: "chosen" } })).toBe("Orders");
    expect(resultPlace(automation({}), { bot, routine: {} })).toBe("Same thread as last time");
    expect(resultPlace(automation({}), { bot, routine: { resultsThreadId: "archived" } })).toBe("Same thread as last time");
  });
});
