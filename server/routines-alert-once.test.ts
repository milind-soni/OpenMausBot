import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRoutine } from "./routine-load.ts";
import { RoutineManager, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = Date.parse("2026-12-01T08:00:00Z");

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-alert-once-"));
  dirs.push(dir);
  let now = START;
  let thread = 0;
  const started: Array<{ botId: string; threadId: string; runId: string }> = [];
  const emitted: Array<Record<string, any>> = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => now,
    emit: (payload) => emitted.push(payload),
    botState: () => "ready",
    goalState: () => "ready",
    createTask: () => ({ threadId: `thread-${++thread}` }),
    startTurn: async (botId, threadId, _prompt, _runOn, _triggerSource, _onDispatchError, runId) => {
      started.push({ botId, threadId, runId });
    },
    interruptTurn: async () => {},
    interruptGoal: async () => {},
  };
  const manager = new RoutineManager(options);
  const setNow = (value: number) => { now = value; };
  const finish = (threadId: string, ok = true) => manager.handleRuntimeEvent({
    eventId: `done-${threadId}-${now}`, provider: "fake", threadId, createdAt: new Date(now).toISOString(),
    type: "turn.completed", ok, ...(ok ? {} : { stopReason: "refusal" }),
  });
  return { manager, options, started, emitted, setNow, finish };
}

const routineInput = (over: Partial<RoutineInput> = {}): RoutineInput => ({
  name: "Price watch",
  prompt: "Tell me when the price drops",
  botId: "bot-a",
  schedule: { type: "interval", everyMinutes: 60, anchorAt: START },
  ...over,
});

async function startScheduled(h: ReturnType<typeof harness>, over: Partial<RoutineInput> = {}) {
  const routine = h.manager.create(routineInput(over));
  h.setNow(routine.nextRunAt!);
  await h.manager.tick();
  const runs = h.manager.listRuns().filter((run) => run.routineId === routine.id && !run.skipped && run.status === "running");
  expect(runs.length).toBeGreaterThan(0);
  return { routine, runs };
}

function posted(_run: RoutineRun, messageId = "line-1") {
  return { state: "posted" as const, threadId: "main", messageId };
}

describe("pausing an automation after firing once", () => {
  it("keeps pause after firing when only the scheduled bots change", () => {
    const h = harness();
    const routine = h.manager.create(routineInput({ pauseAfterFiring: true, sameConversation: false }));
    h.manager.update(routine.id, { botIds: ["bot-a", "bot-b"] });
    const saved = new RoutineManager(h.options).routineById(routine.id);
    expect(saved?.botIds).toEqual(["bot-a", "bot-b"]);
    expect(saved?.pauseAfterFiring).toBe(true);
  });

  it("roundtrips the setting, defaults off, persists it, and keeps it only for recurring scheduled bot automations", () => {
    const h = harness();
    const plain = h.manager.create(routineInput({ name: "Default" }));
    expect(plain.pauseAfterFiring).toBeUndefined();
    const once = h.manager.create(routineInput({ name: "Once", pauseAfterFiring: true, schedule: { type: "once", at: START + 60_000 } }));
    expect(once.pauseAfterFiring).toBeUndefined();
    const room = h.manager.create(routineInput({ name: "Room", pauseAfterFiring: true, target: "room-goal", groupId: "room-1" }));
    expect(room.pauseAfterFiring).toBeUndefined();
    const resetOnce = h.manager.create(routineInput({ name: "Reset once", pauseAfterFiring: true, schedule: { type: "limit_reset", engine: "test", repeat: "once" } }));
    expect(resetOnce.pauseAfterFiring).toBeUndefined();
    const resetEvery = h.manager.create(routineInput({ name: "Reset every", pauseAfterFiring: true, schedule: { type: "limit_reset", engine: "test", repeat: "every_reset" } }));
    expect(resetEvery.pauseAfterFiring).toBeUndefined();
    const brief = h.manager.create(routineInput({ name: "Brief", pauseAfterFiring: true, deliver: "brief" }));
    expect(brief.pauseAfterFiring).toBeUndefined();
    const on = h.manager.create(routineInput({ name: "On", pauseAfterFiring: true }));
    expect(on.pauseAfterFiring).toBe(true);
    expect(new RoutineManager(h.options).routineById(on.id)?.pauseAfterFiring).toBe(true);
    expect(h.manager.update(on.id, { pauseAfterFiring: false })?.pauseAfterFiring).toBeUndefined();
    expect(new RoutineManager(h.options).routineById(on.id)?.pauseAfterFiring).toBeUndefined();
    expect(h.manager.update(on.id, { pauseAfterFiring: true })?.pauseAfterFiring).toBe(true);
    expect(new RoutineManager(h.options).routineById(on.id)?.pauseAfterFiring).toBe(true);
    expect(h.manager.update(on.id, { pauseAfterFiring: true, deliver: "brief" })?.pauseAfterFiring).toBeUndefined();
    expect(new RoutineManager(h.options).routineById(on.id)?.pauseAfterFiring).toBeUndefined();
    expect(h.manager.update(on.id, { deliver: null, pauseAfterFiring: true })?.pauseAfterFiring).toBe(true);
    const current = h.manager.routineById(on.id)!;
    expect(loadRoutine({ ...current, deliver: "brief" }, START)?.pauseAfterFiring).toBeUndefined();
    expect(loadRoutine({ ...current, schedule: { type: "limit_reset", engine: "test", repeat: "once", at: null } }, START)?.pauseAfterFiring).toBeUndefined();
    expect(loadRoutine({ ...current, schedule: { type: "limit_reset", engine: "test", repeat: "every_reset", at: null } }, START)?.pauseAfterFiring).toBeUndefined();
    expect(h.manager.update(on.id, { schedule: { type: "once", at: START + 2 * 60_000 } })?.pauseAfterFiring).toBeUndefined();
  });

  it("keeps a default-off routine on after its scheduled report is posted", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h);
    h.finish("thread-1");
    const before = h.manager.listRoutines()[0]!;
    h.manager.noteReport(runs[0]!.id, posted(runs[0]!));
    const after = h.manager.listRoutines()[0]!;
    expect(after.enabled).toBe(true);
    expect(after.nextRunAt).toBe(before.nextRunAt);
    expect(after.pausedAfterFiringAt).toBeUndefined();
    expect(routine.pauseAfterFiring).toBeUndefined();
  });

  it("pauses only after a completed scheduled run posts its report, not on quiet, pending, failed, missed, manual or output alone", async () => {
    const h = harness();
    const { runs } = await startScheduled(h, { pauseAfterFiring: true });
    const run = runs[0]!;
    h.manager.handleRuntimeEvent({ eventId: "say-1", provider: "fake", threadId: "thread-1", createdAt: new Date(START).toISOString(), type: "item.completed", itemType: "assistant_text", text: "Price dropped" } as never);
    h.finish("thread-1");
    expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)?.output).toContain("Price dropped");
    expect(h.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(h.manager.listRoutines()[0]?.nextRunAt).toBeGreaterThan(h.manager.listRoutines()[0]!.updatedAt);
    h.manager.noteReport(run.id, { state: "pending" });
    expect(h.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    h.manager.noteReport(run.id, { state: "quiet" });
    expect(h.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(h.manager.listRoutines()[0]?.pausedAfterFiringAt).toBeUndefined();

    const quiet = harness();
    const quietRun = (await startScheduled(quiet, { pauseAfterFiring: true })).runs[0]!;
    quiet.finish("thread-1");
    quiet.manager.noteReport(quietRun.id, { state: "quiet" });
    expect(quiet.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(quiet.manager.listRoutines()[0]?.pausedAfterFiringAt).toBeUndefined();

    const failed = harness();
    const failedRun = (await startScheduled(failed, { pauseAfterFiring: true })).runs[0]!;
    failed.finish("thread-1", false);
    expect(failed.manager.listRuns().find((candidate) => candidate.id === failedRun.id)?.status).toBe("failed");
    failed.manager.noteReport(failedRun.id, posted(failedRun));
    expect(failed.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(failed.manager.listRoutines()[0]?.pausedAfterFiringAt).toBeUndefined();

    const manual = harness();
    const manualRoutine = manual.manager.create(routineInput({ pauseAfterFiring: true }));
    const manualRun = manual.manager.runNow(manualRoutine.id)!;
    await manual.manager.tick();
    manual.finish("thread-1");
    manual.manager.noteReport(manualRun.id, posted(manualRun));
    expect(manual.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(manual.manager.listRoutines()[0]?.pausedAfterFiringAt).toBeUndefined();

    const skipped = harness();
    const words = (count: number) => ({ text: `Skipped ${count}`, codes: {} });
    skipped.options.capSkip = () => ({ behind: "cap:test", resetsAt: START + 86_400_000, words });
    const skippedRoutine = skipped.manager.create(routineInput({ pauseAfterFiring: true }));
    skipped.setNow(skippedRoutine.nextRunAt!);
    await skipped.manager.tick();
    const missed = skipped.manager.listRuns().find((candidate) => candidate.routineId === skippedRoutine.id && candidate.status === "missed")!;
    expect(missed).toBeDefined();
    skipped.manager.noteReport(missed.id, posted(missed));
    expect(skipped.manager.listRoutines()[0]).toMatchObject({ enabled: true });
    expect(skipped.manager.listRoutines()[0]?.pausedAfterFiringAt).toBeUndefined();

    const hook = harness();
    const hookRoutine = hook.manager.create(routineInput({ pauseAfterFiring: true }));
    const delivered = hook.manager.enqueueWebhook({
      webhookId: "hook", webhookName: "Hook", prompt: "Handle", botId: "bot-a", runOn: "maus",
      deliveryId: "d1", receivedAt: START,
    });
    await hook.manager.tick();
    hook.finish("thread-1");
    hook.manager.noteReport(delivered.id, posted({ id: delivered.id } as RoutineRun));
    expect(hook.manager.routineById(hookRoutine.id)).toMatchObject({ enabled: true });
    expect(hook.manager.routineById(hookRoutine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("pauses durably on a posted report, cancels queued work, and schedules nothing on the next tick", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
    const run = runs[0]!;
    h.finish("thread-1");
    const pausedAt = START + 90 * 60_000;
    h.setNow(pausedAt);
    h.manager.noteReport(run.id, posted(run));
    const paused = h.manager.listRoutines()[0]!;
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null, pauseAfterFiring: true, pausedAfterFiringAt: pausedAt });
    expect(paused.updatedAt).toBeGreaterThanOrEqual(pausedAt);
    expect(h.emitted.some((frame) => frame.kind === "routine" && frame.routine.enabled === false && frame.routine.pausedAfterFiringAt === pausedAt)).toBe(true);

    const restored = new RoutineManager(h.options);
    expect(restored.routineById(routine.id)).toMatchObject({ enabled: false, nextRunAt: null, pauseAfterFiring: true, pausedAfterFiringAt: pausedAt });
    h.setNow(pausedAt + 24 * 60 * 60_000);
    await restored.tick();
    expect(h.started.filter((start) => start.runId !== run.id)).toHaveLength(0);
    expect(restored.listRuns().filter((candidate) => candidate.routineId === routine.id)).toHaveLength(h.manager.listRuns().filter((candidate) => candidate.routineId === routine.id).length);
  });


  it("pauses when the scheduled alert actually posted in another chat and the run reports quiet postedElsewhere", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
    h.finish("thread-1");
    const firedAt = START + 90 * 60_000;
    h.setNow(firedAt);
    h.manager.noteReport(runs[0]!.id, { state: "quiet", postedElsewhere: true });
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: false, nextRunAt: null, pauseAfterFiring: true, pausedAfterFiringAt: firedAt });
    const restored = new RoutineManager(h.options);
    expect(restored.routineById(routine.id)).toMatchObject({ enabled: false, pausedAfterFiringAt: firedAt });
    h.setNow(START + 3 * 60 * 60_000);
    expect(h.manager.update(routine.id, { enabled: true })).toMatchObject({ enabled: true, pauseAfterFiring: true });
    h.manager.noteReport(runs[0]!.id, { state: "quiet", postedElsewhere: true });
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("does not pause for failure or recovery notices or ordinary quiet reports", async () => {
    for (const notice of ["failure", "recovery", "question", "note"] as const) {
      const h = harness();
      const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
      h.finish("thread-1");
      h.manager.noteReport(runs[0]!.id, { state: "posted", threadId: "main", messageId: `notice-${notice}`, notice });
      expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
      expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
    }
    const quiet = harness();
    const { routine, runs } = await startScheduled(quiet, { pauseAfterFiring: true });
    quiet.finish("thread-1");
    quiet.manager.noteReport(runs[0]!.id, { state: "quiet" });
    expect(quiet.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(quiet.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("re-enables by hand, clears the reason, keeps the toggle, re-arms the next run, and pauses again on a later delivery", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
    h.finish("thread-1");
    h.setNow(START + 90 * 60_000);
    h.manager.noteReport(runs[0]!.id, posted(runs[0]!));
    expect(h.manager.routineById(routine.id)?.enabled).toBe(false);
    h.setNow(START + 3 * 60 * 60_000);
    const resumed = h.manager.update(routine.id, { enabled: true })!;
    expect(resumed.enabled).toBe(true);
    expect(resumed.pauseAfterFiring).toBe(true);
    expect(resumed.pausedAfterFiringAt).toBeUndefined();
    expect(resumed.nextRunAt).toBeGreaterThan(START + 3 * 60 * 60_000);
    expect(new RoutineManager(h.options).routineById(routine.id)).toMatchObject({ enabled: true, pauseAfterFiring: true });
    expect(new RoutineManager(h.options).routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();

    h.setNow(resumed.nextRunAt!);
    await h.manager.tick();
    const second = h.manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running" && candidate.id !== runs[0]!.id)!;
    expect(second).toBeDefined();
    h.finish(second.threadId!, true);
    const firedAt = h.manager.listRoutines()[0]!.nextRunAt! - 60 * 60_000;
    h.setNow(firedAt);
    h.manager.noteReport(second.id, posted(second, "line-2"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: false, nextRunAt: null, pauseAfterFiring: true, pausedAfterFiringAt: firedAt });
    const restored = new RoutineManager(h.options);
    expect(restored.routineById(routine.id)).toMatchObject({ enabled: false, pausedAfterFiringAt: firedAt, pauseAfterFiring: true });
  });

  it("still emits cancelled runs and interrupts waiting ones when the save after pausing throws", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true, botIds: ["bot-a", "bot-b"] });
    const [first, second] = runs;
    expect(second).toBeDefined();
    h.manager.handleRuntimeEvent({ eventId: "ask-second", provider: "fake", threadId: second!.threadId!, createdAt: new Date(START).toISOString(), type: "request.opened", requestType: "question", tool: "ask", summary: "Which account?" } as never);
    expect(h.manager.listRuns().find((candidate) => candidate.id === second!.id)?.status).toBe("waiting");
    h.finish(first!.threadId!);
    const interrupted: Array<{ botId: string; threadId: string }> = [];
    h.options.interruptTurn = async (botId, threadId) => { interrupted.push({ botId, threadId }); };
    vi.spyOn(h.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => h.manager.noteReport(first!.id, posted(first!))).toThrow("disk full");
    expect(h.manager.listRuns().find((candidate) => candidate.id === second!.id)).toMatchObject({ status: "cancelled", error: "The routine was paused while this run waited for you" });
    expect(interrupted).toEqual([{ botId: second!.botId, threadId: second!.threadId }]);
    expect(h.emitted.some((frame) => frame.kind === "routine.run" && frame.run.id === second!.id && frame.run.status === "cancelled")).toBe(true);
    expect(h.emitted.some((frame) => frame.kind === "routine" && frame.routine.id === routine.id && frame.routine.enabled === false)).toBe(true);
  });

  it("does not let a run from before a manual re-enable pause again, while a run started after it still pauses", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
    const old = runs[0]!;
    h.finish(old.threadId!);
    h.setNow(START + 3 * 60 * 60_000);
    expect(h.manager.update(routine.id, { enabled: false })?.enabled).toBe(false);
    h.setNow(START + 4 * 60 * 60_000);
    expect(h.manager.update(routine.id, { enabled: true })?.enabled).toBe(true);
    h.setNow(START + 4.5 * 60 * 60_000);
    h.manager.noteReport(old.id, posted(old, "old-line"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
    const next = h.manager.listRoutines()[0]!.nextRunAt!;
    h.setNow(next);
    await h.manager.tick();
    const fresh = h.manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running" && candidate.id !== old.id)!;
    expect(fresh).toBeDefined();
    h.finish(fresh.threadId!);
    const firedAt = next + 60_000;
    h.setNow(firedAt);
    h.manager.noteReport(fresh.id, posted(fresh, "new-line"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: false, nextRunAt: null, pausedAfterFiringAt: firedAt });
  });

  it("rolls back the handled mark on runs when re-enabling fails to save", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true });
    const old = runs[0]!;
    h.finish(old.threadId!);
    h.setNow(START + 30 * 60_000);
    h.manager.update(routine.id, { enabled: false });
    const save = vi.spyOn(h.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => h.manager.update(routine.id, { enabled: true })).toThrow("disk full");
    save.mockRestore();
    expect(h.manager.routineById(routine.id)?.enabled).toBe(false);
    expect((h.manager as unknown as { runs: RoutineRun[] }).runs.find((run) => run.id === old.id)?.pauseAfterFiringHandled).toBeUndefined();
    h.setNow(START + 40 * 60_000);
    expect(h.manager.update(routine.id, { enabled: true })?.enabled).toBe(true);
    h.manager.noteReport(old.id, posted(old, "old-line"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("clears the reason on an explicit pause and does not re-pause on stale or duplicate reports, even after a restart", async () => {
    const h = harness();
    const { routine, runs } = await startScheduled(h, { pauseAfterFiring: true, botIds: ["bot-a", "bot-b"] });
    const [first, second] = runs;
    expect(second).toBeDefined();
    h.finish(first!.threadId!);
    const firedAt = START + 90 * 60_000;
    h.setNow(firedAt);
    h.manager.noteReport(first!.id, posted(first!, "line-1"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: false, pausedAfterFiringAt: firedAt });

    const reenabledAt = START + 3 * 60 * 60_000;
    h.setNow(reenabledAt);
    const resumed = h.manager.update(routine.id, { enabled: true });
    expect(resumed).toMatchObject({ enabled: true, pauseAfterFiring: true });
    expect(resumed?.pausedAfterFiringAt).toBeUndefined();
    h.manager.noteReport(first!.id, posted(first!, "line-1"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
    h.manager.noteReport(first!.id, posted(first!, "line-1-duplicate"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();

    // A run from before the pause finishing after the person re-enabled it is stale.
    h.finish(second!.threadId!);
    h.manager.noteReport(second!.id, posted(second!, "line-2"));
    expect(h.manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(h.manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();

    const restored = new RoutineManager(h.options);
    restored.noteReport(first!.id, posted(first!, "line-1-after-restart"));
    expect(restored.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(restored.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
    expect(restored.update(routine.id, { enabled: false })?.pausedAfterFiringAt).toBeUndefined();
  });
});
