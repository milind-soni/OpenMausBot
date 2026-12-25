import { beforeEach, describe, expect, it } from "vitest";

import type { Automation } from "./automations";
import { setLocale } from "./i18n";
import type { RoutineRun, RoutineSchedule } from "./routines";
import { automationLine, automationName, callLine, draftSchedule, whenDraft } from "./team-automations";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute).getTime();
const daily = (weekdays: number[], time = "09:00"): RoutineSchedule => ({ type: "daily", time, weekdays });
const run = (status: RoutineRun["status"], extra: Partial<RoutineRun> = {}) => ({ id: status, routineId: "a", status, scheduledFor: 1, createdAt: 1, ...extra }) as RoutineRun;
const one = (extra: Partial<Automation> = {}): Automation => ({ kind: "schedule", id: "a", name: "Digest", botId: "b", instructions: "send me a digest", enabled: true, schedule: daily([1]), nextRunAt: null, runs: [], ...extra });
const bot = { id: "b", name: "Prod triage" };
const line = (extra: Partial<Automation> = {}, config: Parameters<typeof automationLine>[2] = null) => automationLine(one(extra), bot, config);

beforeEach(() => setLocale("en"));

describe("the line under an automation", () => {
  it("says when it runs", () => { expect(line()).toEqual({ line: "Every Monday at 9 AM", act: false }); });
  it("says it is paused, whatever its last run did", () => { expect(line({ enabled: false, runs: [run("failed")] })).toEqual({ line: "Paused", act: false }); });
  it("says that the last run failed or was missed, and still when the next one is", () => {
    expect(line({ runs: [run("failed")] })).toEqual({ line: "Last run failed · Every Monday at 9 AM", act: true });
    expect(line({ runs: [run("missed")] })).toEqual({ line: "Last run was missed · Every Monday at 9 AM", act: true });
  });
  it("keeps an older failure in sight until someone has seen it", () => {
    const runs = [run("completed", { scheduledFor: 2 }), run("failed")];
    expect(line({ runs }).act).toBe(true);
    expect(line({ runs: [runs[0]!, { ...runs[1]!, seenAt: 3 }] })).toEqual({ line: "Every Monday at 9 AM", act: false });
  });
  it("says that its bot is paused, and that a one-time one whose time came waits for it", () => {
    const once = (when: number) => ({ schedule: { type: "once", at: when } as RoutineSchedule, nextRunAt: when }), held = { heldBots: ["b"] };
    expect(line({ nextRunAt: Date.now() + 60_000 }, held)).toEqual({ line: "Prod triage is paused", act: false });
    expect(line(once(at(1, 9)), held)).toEqual({ line: "Waiting for Prod triage to resume", act: false });
  });
  it("says that the team's limit is what a one-time one was moved for", () => {
    const resetsAt = Date.UTC(2099, 0, 1), limit = { teamLimit: { resetsAt } };
    expect(line({ schedule: { type: "once", at: resetsAt }, nextRunAt: resetsAt }, limit).line).toBe("The team's limit is reached. Bots start again on Jan 1.");
    expect(line({}, limit).line).toBe("Every Monday at 9 AM");
  });
  it("follows a one-time one until it is over, which is off from the moment it starts", () => {
    const once = (...runs: RoutineRun[]) => line({ enabled: false, schedule: { type: "once", at: at(1, 9) }, runs });
    expect([once(run("queued")), once(run("running"))]).toEqual([{ line: "Running now", act: false }, { line: "Running now", act: false }]);
    expect(once(run("waiting"))).toEqual({ line: "It's waiting for your answer.", act: true });
    expect(once(run("completed"))).toEqual({ line: "Done", act: false });
    expect(once(run("cancelled"))).toEqual({ line: "Didn't finish", act: true });
  });
  it("names what sends to a webhook, and a call", () => {
    expect(line({ kind: "webhook", schedule: undefined, name: "Status page form" }).line).toBe("When your status page form sends something");
    expect(callLine({ schedule: { type: "daily", time: "09:00", weekdays: [1] } })).toBe("Call · Every Monday at 9 AM");
    expect(callLine({ schedule: { type: "once", at: at(13, 20, 33) } })).toBe("Call · On Sun, Sep 13 at 8:33 PM");
  });
  it("is named by what it does when nobody named it", () => { expect(automationName({ name: " ", instructions: "send me a digest" })).toMatch(/digest/i); });
});

describe("the When fields", () => {
  it.each([
    ["daily", daily([0, 1, 2, 3, 4, 5, 6])], ["weekdays", daily([1, 2, 3, 4, 5], "07:30")], ["weekly", daily([4], "16:00")], ["once", { type: "once", at: at(20, 15, 5) }],
  ] as const)("read a schedule and give the same one back: %s", (repeat, schedule) => {
    const draft = whenDraft(schedule as RoutineSchedule, at(1, 8));
    expect(draft.repeat).toBe(repeat);
    expect(draftSchedule(draft, schedule as RoutineSchedule, at(1, 8))).toEqual(schedule);
  });
  it.each([[daily([1, 3])], [{ type: "interval", everyMinutes: 60, anchorAt: 5 } as RoutineSchedule]])("keep a rhythm they can't show as it is", (schedule) => {
    expect(draftSchedule(whenDraft(schedule), schedule)).toBe(schedule);
  });
  it("start a new one on weekday mornings", () => { expect(draftSchedule(whenDraft(undefined), undefined)).toEqual(daily([1, 2, 3, 4, 5])); });
  it("give nothing for a time that is over or empty", () => {
    const draft = whenDraft({ type: "once", at: at(1, 9) });
    expect(draftSchedule(draft, undefined, at(2, 9))).toBeNull();
    expect(draftSchedule({ ...draft, repeat: "daily", time: "" }, undefined)).toBeNull();
  });
});
