import { describe, expect, it } from "vitest";

import { runLine } from "@/lib/automations";
import { ROUTINE_HANDOFF_WAIT, type RoutineRun } from "@/lib/routines";
import { ROUTINE_PERSON_WAIT } from "../../../../shared/routines";
import { matchingSteps, pickableRuns, runStates, shownRun, STEP_EDGES, STEP_WIDTH, tidyPositions } from "./canvas-graph";

const run = (patch: Partial<RoutineRun>): RoutineRun => ({
  id: "run-1", routineId: "r1", routineName: "Morning brief", target: "bot", botId: "b1", runOn: "maus",
  scheduledFor: 1, status: "completed", manual: false, createdAt: 1, ...patch,
});

describe("the canvas of an automation", () => {
  it("joins its trigger to its bot and its bot to its results, left to right without overlap", () => {
    expect(STEP_EDGES.map((edge) => `${edge.source}>${edge.target}`)).toEqual(["trigger>bot", "bot>result"]);
    const at = tidyPositions();
    expect(at.bot.x - at.trigger.x).toBeGreaterThan(STEP_WIDTH);
    expect(at.result.x - at.bot.x).toBeGreaterThan(STEP_WIDTH);
  });

  it("shows nothing on the steps before a run", () => {
    expect(runStates(undefined)).toEqual({});
  });

  it("shows what one run did at each step", () => {
    expect(runStates(run({ status: "queued" }))).toEqual({ trigger: "waiting" });
    expect(runStates(run({ status: "running" }))).toEqual({ trigger: "done", bot: "running" });
    expect(runStates(run({ status: "completed", report: { state: "posted", threadId: "t", messageId: "m" } }))).toEqual({ trigger: "done", bot: "done", result: "done" });
    expect(runStates(run({ status: "completed", report: { state: "pending" } }))).toEqual({ trigger: "done", bot: "done", result: "running" });
    expect(runStates(run({ status: "completed", threadId: "work", report: { state: "quiet" } }))).toEqual({ trigger: "done", bot: "done", result: "done" });
    expect(runStates(run({ status: "failed" }))).toEqual({ trigger: "done", bot: "failed", result: "skipped" });
    expect(runStates(run({ status: "failed", report: { state: "posted", threadId: "t", messageId: "m" } }))).toEqual({ trigger: "done", bot: "failed", result: "done" });
    expect(runStates(run({ status: "cancelled" }))).toEqual({ trigger: "done", bot: "skipped", result: "skipped" });
    expect(runStates(run({ status: "missed" }))).toEqual({ trigger: "skipped" });
  });

  it("ends at the trigger when a check found nothing new, since its bot never started", () => {
    expect(runStates(run({ status: "completed", report: { state: "quiet" }, resultsThreadId: "chat" }))).toEqual({ trigger: "done" });
  });

  it("calls the results delivered in another chat only with a report of them there", () => {
    const elsewhere = { status: "completed", threadId: "work", resultsThreadId: "chat", output: "Three stories" } as const;
    expect(runStates(run(elsewhere))).toEqual({ trigger: "done", bot: "done" });
    expect(runStates(run({ ...elsewhere, partial: true, error: "One source was down" }))).toEqual({ trigger: "done", bot: "partial" });
    expect(runStates(run({ ...elsewhere, report: { state: "posted", threadId: "chat", messageId: "m" } }))).toEqual({ trigger: "done", bot: "done", result: "done" });
  });

  it("calls the results delivered with no report where the run's own conversation, the brief or a room holds them", () => {
    const delivered = { trigger: "done", bot: "done", result: "done" };
    expect(runStates(run({ threadId: "work", resultsThreadId: "work" }))).toEqual(delivered);
    expect(runStates(run({ threadId: "work", resultsThreadId: "chat", deliver: "brief" }))).toEqual(delivered);
    expect(runStates(run({ target: "room-goal", groupId: "room", threadId: "work", resultsThreadId: "chat" }))).toEqual(delivered);
  });

  it("asks for the person only when the run waits on them, not on a teammate's work", () => {
    expect(runStates(run({ status: "waiting" }))).toEqual({ trigger: "done", bot: "needsYou" });
    expect(runStates(run({ status: "waiting", attention: ROUTINE_PERSON_WAIT }))).toEqual({ trigger: "done", bot: "needsYou" });
    expect(runStates(run({ status: "waiting", attention: ROUTINE_HANDOFF_WAIT }))).toEqual({ trigger: "done", bot: "running" });
  });

  it("shows a run whose reply came back before a step failed as partly done, with its results delivered", () => {
    for (const status of ["completed", "failed"] as const) {
      expect(runStates(run({ status, partial: true, output: "Two of three", error: "The third source was down" }))).toEqual({ trigger: "done", bot: "partial", result: "done" });
    }
  });

  it("offers every run that started, never a row that only counts skipped occurrences", () => {
    const counted = run({ id: "counted", status: "missed", skipped: { count: 3, firstAt: 1, lastAt: 2 } });
    const told = run({ id: "told", status: "missed", skipped: { count: 1, firstAt: 1, lastAt: 1, told: true } });
    expect(pickableRuns({ runs: [run({}), counted, told] }).map((one) => one.id)).toEqual(["run-1", "told"]);
  });

  it("shows the newest run, a queued one too, and never an older one in its place", () => {
    const queued = run({ id: "queued", status: "queued" });
    const done = run({ id: "done" });
    expect(shownRun({ runs: [queued, done] })?.id).toBe("queued");
    expect(shownRun({ runs: [queued, run({ id: "queued-2", status: "queued" })] })?.id).toBe("queued");
    expect(shownRun({ runs: [run({ id: "counted", status: "missed", skipped: { count: 2, firstAt: 1, lastAt: 2 } }), done] })?.id).toBe("done");
    expect(shownRun({ runs: [] })).toBeUndefined();
  });

  it("finds a step by every word of a search, in canvas order", () => {
    const texts = { trigger: "Every weekday at 9 AM", bot: "Find news about AI and startups Scout", result: "Same thread as last time" };
    expect(matchingSteps("news ai", texts)).toEqual(["bot"]);
    expect(matchingSteps("weekday", texts)).toEqual(["trigger"]);
    expect(matchingSteps("  ", texts)).toEqual([]);
    expect(matchingSteps("time", texts)).toEqual(["result"]);
  });

  it("reads a run's result as text in a one-line row, never with its markdown marks", () => {
    const reply = "**Draft One Fresh Scene Today**\n\n- a list item with a [link](https://example.com) and `code`";
    expect(runLine(run({ output: reply })).text).toBe("Draft One Fresh Scene Today");
    expect(runLine(run({ output: "Use `npm test`, see [the docs](https://example.com) and **ship**" })).text).toBe("Use npm test, see the docs and ship");
    expect(runLine(run({ output: "```json\n{\"ok\": true}\n```" })).text).toBe("{\"ok\": true}");
    expect(runLine(run({ output: "---\n\nWeekly numbers" })).text).toBe("Weekly numbers");
  });
});
