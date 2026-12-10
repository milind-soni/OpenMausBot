import { describe, expect, it } from "vitest";

import { OWN_SERVER_LENDER } from "./person-key.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { ROUTINE_LEND_NOT_HERE, ROUTINE_LEND_OWNER_EDITS, ROUTINE_LEND_OWNER_ONLY, routineLendRefusal, routineLentPerson, routineLentPersonFrom, type RoutineLendFacts, type RoutineLendRequest } from "./routine-lending.ts";

const own = { admin: null };

const routine = (patch: Partial<Routine> = {}): Routine => ({
  id: "routine-1", name: "Nightly check", prompt: "Open Notepad.", target: "bot", botId: "bot-1",
  runOn: "maus", enabled: true, useLentComputer: true,
  schedule: { type: "interval", everyMinutes: 60, anchorAt: 1 }, durationMinutes: 30,
  nextRunAt: null, createdAt: 1, updatedAt: 1, ...patch,
});

const run = (patch: Partial<RoutineRun> = {}): RoutineRun => ({
  id: "run-1", routineId: "routine-1", routineName: "Nightly check", prompt: "Open Notepad.", target: "bot", botId: "bot-1",
  runOn: "maus", scheduledFor: 1, status: "running", manual: false, threadId: "thread-1",
  useLentComputer: true, createdAt: 1, ...patch,
});

const request = (patch: Partial<RoutineLendRequest> = {}): RoutineLendRequest => ({
  generation: "generation-1", generations: new Set(["generation-1"]), automationRunId: "run-1", ...patch,
});

const facts = (patch: Partial<RoutineLendFacts> = {}): RoutineLendFacts => ({
  own, threadId: "thread-1", generation: "generation-1", request: request(),
  runs: [run()], routines: [routine()], authored: () => true, packaged: () => false, ...patch,
});

describe("routine lending proof", () => {
  it("lends the one person's computers when every condition holds", () => {
    expect(routineLentPerson(facts())).toBe(OWN_SERVER_LENDER);
  });

  it("lends nothing on a server someone else can sign in to", () => {
    expect(routineLentPerson(facts({ own: null }))).toBeNull();
  });

  it("lends nothing to a routine that did not opt in, a stopped request, or another turn generation", () => {
    expect(routineLentPerson(facts({ runs: [run({ useLentComputer: undefined })] }))).toBeNull();
    expect(routineLentPerson(facts({ request: request({ stopped: true }) }))).toBeNull();
    expect(routineLentPerson(facts({ request: request({ generation: "older", generations: new Set(["older"]) }) }))).toBeNull();
    expect(routineLentPerson(facts({ request: request({ generations: new Set(["generation-1", "older"]) }) }))).toBe(OWN_SERVER_LENDER);
    expect(routineLentPerson(facts({ request: request({ generations: new Set() }) }))).toBeNull();
    expect(routineLentPerson(facts({ request: undefined }))).toBeNull();
  });

  it("lends nothing without the run this exact turn belongs to", () => {
    expect(routineLentPerson(facts({ request: request({ automationRunId: undefined }) }))).toBeNull();
    expect(routineLentPerson(facts({ request: request({ automationRunId: "other-run" }) }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ threadId: "other-thread" })] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ status: "queued" })] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ status: "completed" })] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ webhookId: "hook-1" })] }))).toBeNull();
  });

  it("never lends to a run that continues an earlier conversation, or to an event's run", () => {
    expect(routineLentPerson(facts({ runs: [run({ sameConversation: true })] }))).toBeNull();
    expect(routineLentPerson(facts({ routines: [routine({ schedule: { type: "limit_reset", engine: "claude", repeat: "once", at: 1 } })] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ eventSource: "wait" })] }))).toBeNull();
  });

  it("never lends to a room goal", () => {
    expect(routineLentPerson(facts({ runs: [run({ target: "room-goal" })] }))).toBeNull();
    expect(routineLentPerson(facts({ routines: [routine({ target: "room-goal", groupId: "room-1" })] }))).toBeNull();
  });

  it("never lends to a routine another bot created", () => {
    expect(routineLentPerson(facts({ routines: [routine({ sourceThreadId: "chat-thread" })] }))).toBeNull();
    expect(routineLentPerson(facts({ authored: () => false }))).toBeNull();
    expect(routineLentPerson(facts({ packaged: () => true }))).toBeNull();
    // An edit by something else since the person's record was written no longer matches it.
    expect(routineLentPerson(facts({ routines: [routine({ prompt: "Changed by a bot." })] , authored: (candidate) => candidate.prompt === "Open Notepad." }))).toBeNull();
  });

  it("lends nothing when the queued run no longer matches the routine the person saved", () => {
    expect(routineLentPerson(facts({ runs: [run({ prompt: "Changed by a bot." })] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [run({ botId: "bot-2" })] }))).toBeNull();
  });

  it("lends nothing when the opt-in was revoked before the run started", () => {
    expect(routineLentPerson(facts({ runs: [run({ useLentComputer: undefined })] }))).toBeNull();
  });

  it("reads the run and routine from the manager only for a routine turn on an own server", () => {
    const manager = { listRuns: () => [run()], listRoutines: () => [routine()], packageStamps: () => [] };
    expect(routineLentPersonFrom(own, request(), "thread-1", "generation-1", manager, () => true)).toBe(OWN_SERVER_LENDER);
    expect(routineLentPersonFrom(own, request(), "thread-1", "generation-1", { ...manager, packageStamps: () => [{ routineId: "routine-1" }] }, () => true)).toBeNull();
    expect(routineLentPersonFrom(null, request(), "thread-1", "generation-1", manager, () => true)).toBeNull();
    expect(routineLentPersonFrom(own, undefined, "thread-1", "generation-1", manager, () => true)).toBeNull();
    expect(routineLentPersonFrom(own, request(), "thread-1", "generation-1", null, () => true)).toBeNull();
  });
});

describe("a wait's follow-up set in the owner's own chat", () => {
  const waitRun = (patch: Partial<RoutineRun> = {}) => run({
    routineId: "wait:w1", routineName: "the build", prompt: "[Wait finished: the build] Deploy it.", triggerSource: "webhook",
    webhookId: "wait:w1", deliveryId: "w1", eventSource: "wait", waitLends: true, resultsThreadId: "thread-1", useLentComputer: undefined, ...patch,
  });

  it("lends the one person's computers to the follow-up of a wait their own turn could lend to", () => {
    expect(routineLentPerson(facts({ runs: [waitRun()], routines: [] }))).toBe(OWN_SERVER_LENDER);
  });

  it("lends nothing to a wait that did not carry it, another event, another chat, or a server someone else signs in to", () => {
    expect(routineLentPerson(facts({ runs: [waitRun({ waitLends: undefined })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ eventSource: "app" })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ eventSource: undefined })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ webhookId: "hook-1" })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ resultsThreadId: "other-thread" })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ sameConversation: true })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ runs: [waitRun({ status: "completed" })], routines: [] }))).toBeNull();
    expect(routineLentPerson(facts({ own: null, runs: [waitRun()], routines: [] }))).toBeNull();
  });

  it("lends nothing to a wait's follow-up while a guest can sign in, read when it wakes", () => {
    expect(routineLentPerson(facts({ runs: [waitRun()], routines: [], guests: true }))).toBeNull();
    const manager = { listRuns: () => [waitRun()], listRoutines: () => [], packageStamps: () => [] };
    expect(routineLentPersonFrom(own, request(), "thread-1", "generation-1", manager, () => true, () => true)).toBeNull();
    expect(routineLentPersonFrom(own, request(), "thread-1", "generation-1", manager, () => true, () => false)).toBe(OWN_SERVER_LENDER);
  });
});

describe("who may turn the opt-in on", () => {
  it("is the owner on their own server, and only where a routine can lend", () => {
    expect(routineLendRefusal({ useLentComputer: true }, undefined, true, true)).toBeNull();
    expect(routineLendRefusal({ useLentComputer: true }, undefined, false, true)).toEqual({ status: 403, error: ROUTINE_LEND_OWNER_ONLY });
    expect(routineLendRefusal({ useLentComputer: true }, { useLentComputer: true }, false, true)).toEqual({ status: 403, error: ROUTINE_LEND_OWNER_ONLY });
    expect(routineLendRefusal({ useLentComputer: true }, undefined, true, false)).toEqual({ status: 409, error: ROUTINE_LEND_NOT_HERE });
    // The owner keeps one already on where lending has since stopped; it lends nothing there until it can.
    expect(routineLendRefusal({ useLentComputer: true }, { useLentComputer: true }, true, false)).toBeNull();
  });

  it("lets anyone turn it off, pause or resume it, or edit a routine without it", () => {
    for (const body of [{ useLentComputer: false }, { useLentComputer: false, prompt: "New words." }, { enabled: false }, null, "text"]) expect(routineLendRefusal(body, { useLentComputer: true }, false, false)).toBeNull();
    expect(routineLendRefusal({ prompt: "New words." }, undefined, false, false)).toBeNull();
  });

  it("keeps anyone else from changing what a routine with it runs, so their words never count as the owner's", () => {
    expect(routineLendRefusal({ prompt: "New words." }, { useLentComputer: true }, false, true)).toEqual({ status: 403, error: ROUTINE_LEND_OWNER_EDITS });
    expect(routineLendRefusal({ enabled: true, schedule: { type: "daily" } }, { useLentComputer: true }, false, true)).toEqual({ status: 403, error: ROUTINE_LEND_OWNER_EDITS });
    expect(routineLendRefusal({ prompt: "New words.", useLentComputer: true }, { useLentComputer: true }, true, false)).toBeNull();
  });
});
