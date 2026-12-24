import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";

const dirs: string[] = [];
function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-lending-"));
  dirs.push(dir);
  return join(dir, "routines.json");
}

function harness() {
  const now = new Date(2026, 10, 30, 9, 0, 0).getTime();
  let bot: "ready" | "busy" | "missing" = "ready";
  const started: string[] = [];
  const startedGoals: string[] = [];
  const options: RoutineManagerOptions = {
    file: tempFile(),
    now: () => now,
    botState: () => bot,
    goalState: () => bot,
    createTask: (_botId, _title, run) => ({ threadId: run ? `thread-${run.id}` : "thread" }),
    createGoalTask: (_groupId, _title) => ({ threadId: "goal-thread" }),
    startTurn: async (_botId, threadId) => { started.push(threadId); },
    startGoal: async (_groupId, threadId) => { startedGoals.push(threadId); },
    interruptTurn: async () => {},
    interruptGoal: async () => {},
  };
  return {
    manager: new RoutineManager(options),
    options,
    now,
    started,
    startedGoals,
    setBot: (value: typeof bot) => (bot = value),
  };
}

const input = (patch: Record<string, unknown> = {}) => ({
  name: "Nightly check", prompt: "Open Notepad.", botId: "bot-1",
  schedule: { type: "once" as const, at: new Date(2026, 10, 30, 10, 0, 0).getTime() },
  useLentComputer: true,
  ...patch,
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a routine's lent-computer opt-in on its runs", () => {
  it("is saved with the routine, copied to a run it starts, and read back from disk", async () => {
    const h = harness();
    const routine = h.manager.create(input());
    expect(routine.useLentComputer).toBe(true);
    const queued = h.manager.runNow(routine.id)!;
    expect(queued.useLentComputer).toBe(true);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    const live = h.manager.listRuns().find((run) => run.id === queued.id)!;
    expect(live).toMatchObject({ status: "running", useLentComputer: true });
    const again = new RoutineManager(h.options);
    expect(again.listRoutines()[0]!.useLentComputer).toBe(true);
    expect(again.listRuns()[0]!.useLentComputer).toBe(true);
  });

  it("keeps the opt-in for the occurrence that uses up a once schedule", async () => {
    const h = harness();
    const routine = h.manager.create(input({ schedule: { type: "once", at: h.now } }));
    expect(routine.enabled).toBe(true);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", useLentComputer: true });
    expect(h.manager.listRoutines()[0]!.enabled).toBe(false);
  });

  it("does not lend a manual run of a routine that is off", () => {
    const h = harness();
    const routine = h.manager.create(input());
    h.manager.update(routine.id, { enabled: false });
    expect(h.manager.runNow(routine.id)?.useLentComputer).toBeUndefined();
  });

  it("drops it from a queued run the moment it is unchecked, so that run starts without it", async () => {
    const h = harness();
    const routine = h.manager.create(input());
    const queued = h.manager.runNow(routine.id)!;
    h.setBot("busy");
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    h.manager.update(routine.id, { useLentComputer: false });
    expect(h.manager.listRuns().find((run) => run.id === queued.id)?.useLentComputer).toBeUndefined();
    h.setBot("ready");
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns().find((run) => run.id === queued.id)).toMatchObject({ status: "running" });
    expect(h.manager.listRuns().find((run) => run.id === queued.id)?.useLentComputer).toBeUndefined();
  });

  it("drops it from a queued run when the routine is turned off, and that run is cancelled", async () => {
    const h = harness();
    const routine = h.manager.create(input());
    const queued = h.manager.runNow(routine.id)!;
    h.setBot("busy");
    await h.manager.tick();
    h.manager.update(routine.id, { enabled: false });
    expect(h.manager.listRuns().find((run) => run.id === queued.id)).toMatchObject({ status: "cancelled" });
    expect(h.manager.listRuns().find((run) => run.id === queued.id)?.useLentComputer).toBeUndefined();
    h.setBot("ready");
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    expect(h.manager.listRoutines()[0]!.useLentComputer).toBe(true);
  });

  it("is never saved on a routine a chat card proposed or an installed package brought", () => {
    const h = harness();
    const chat = h.manager.create(input(), {
      requestId: "request-1", messageId: "message-1", botId: "bot-1", threadId: "chat-thread",
      action: "create", fingerprintVersion: 1, fingerprint: "a".repeat(64),
    });
    expect(chat).toMatchObject({ sourceThreadId: "chat-thread" });
    expect(chat.useLentComputer).toBeUndefined();
    const packaged = h.manager.create(input({ name: "Packaged" }));
    const hash = "b".repeat(64);
    h.manager.stampInstalledPackage(packaged.id, {
      installId: "c".repeat(32), key: "nightly",
      parts: { name: { r: hash, w: hash }, prompt: { r: hash, w: hash }, schedule: { r: hash, w: hash }, target: { r: hash, w: hash } },
    });
    expect(h.manager.update(packaged.id, { useLentComputer: true })?.useLentComputer).toBeUndefined();
  });

  it("is never carried by a room goal", async () => {
    const h = harness();
    const routine = h.manager.create(input({ target: "room-goal", groupId: "room-1" }));
    expect(routine.useLentComputer).toBeUndefined();
    const run = h.manager.runNow(routine.id)!;
    expect(run.useLentComputer).toBeUndefined();
    await h.manager.tick();
    expect(h.startedGoals).toHaveLength(1);
    expect(h.manager.listRuns()[0]!.useLentComputer).toBeUndefined();
  });

  it("is not changed by a chat card's update, and is never kept with one conversation per routine", () => {
    const h = harness();
    expect(h.manager.create(input({ name: "Default", useLentComputer: false, schedule:{ type: "interval", everyMinutes: 60, anchorAt: h.now } })).sameConversation).toBe(true);
    const routine = h.manager.create(input({ useLentComputer: false, sameConversation: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: h.now } }));
    const card ={ requestId: "request-2", messageId: "message-2", botId: "bot-1", threadId: "chat-thread", action: "update" as const, fingerprintVersion: 1 as const, fingerprint: "d".repeat(64) };
    expect(h.manager.update(routine.id, { useLentComputer: true, timeoutMinutes: 15 }, card)?.useLentComputer).toBeUndefined();
    expect(h.manager.update(routine.id, { useLentComputer: true })?.useLentComputer).toBe(true);
    expect(() => h.manager.update(routine.id, { sameConversation: true })).toThrow(/one conversation/);
    expect(() => h.manager.create(input({ name: "Both", sameConversation: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: h.now } }))).toThrow(/one conversation/);
    expect(h.manager.update(routine.id, { sameConversation: true, useLentComputer: false })).toMatchObject({ sameConversation: true });
    expect(() => h.manager.create(input({ name: "Reset", schedule: { type: "limit_reset", engine: "claude", repeat: "once" } }))).toThrow(/limit-reset/);
  });
});
