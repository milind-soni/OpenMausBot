import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";

const RETRY_MS = 10_000;
let dir: string, manager: RoutineManager, passes: ReturnType<typeof vi.spyOn>;
let bots: Record<string, "ready" | "busy">, chatting: Set<string>, started: string[], options: RoutineManagerOptions;

function boot(): void {
  manager = new RoutineManager(options);
  passes = vi.spyOn(manager, "tick");
  manager.start();
}
const event = (deliveryId: string, botId = "scout", sameConversation = false) => manager.enqueueWebhook({
  webhookId: `hook-${botId}`, webhookName: "Deploys", prompt: deliveryId, botId, runOn: "maus", deliveryId, receivedAt: Date.now(), sameConversation,
});
const settle = () => vi.advanceTimersByTimeAsync(1);
const end = (threadId: string) => manager.handleRuntimeEvent({ eventId: threadId, provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok: true });

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-09-13T08:00:00Z") });
  dir = mkdtempSync(join(tmpdir(), "omb-behind-busy-"));
  bots = {}; chatting = new Set(); started = [];
  let threads = 0;
  options = {
    file: join(dir, "routines.json"),
    botState: (botId) => bots[botId] ?? "ready",
    turnLive: (run) => Boolean(run.threadId && chatting.has(run.threadId)),
    createTask: () => ({ threadId: `thread-${++threads}` }),
    startTurn: async (_botId, threadId) => { started.push(threadId); },
  };
  boot();
  await settle();
});
afterEach(() => {
  manager.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("a run waiting behind a busy bot", () => {
  it("starts when the bot's work ends, not at the next retry", async () => {
    bots.scout = "busy";
    event("one");
    await settle();
    expect(started).toEqual([]);
    bots.scout = "ready";
    manager.botChanged();
    await settle();
    expect(started).toEqual(["thread-1"]);
  });

  it("starts at the retry, at the latest, when nothing says the bot is free", async () => {
    bots.scout = "busy";
    event("one");
    await settle();
    bots.scout = "ready";
    await vi.advanceTimersByTimeAsync(RETRY_MS - 10);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(started).toEqual(["thread-1"]);
  });

  it("costs no pass for changes while the bot still works, and one pass for a burst of changes as it ends", async () => {
    bots.scout = "busy";
    event("one");
    await settle();
    const before = passes.mock.calls.length;
    for (let change = 0; change < 200; change++) { manager.botChanged(); await vi.advanceTimersByTimeAsync(5); }
    expect(passes.mock.calls.length).toBe(before);
    bots.scout = "ready";
    for (let change = 0; change < 200; change++) manager.botChanged();
    await settle();
    expect(passes.mock.calls.length).toBe(before + 1);
    expect(started).toHaveLength(1);
  });

  it("starts a run whose bot frees while a pass is still starting another run, with no later change", async () => {
    bots.scout = "busy";
    event("one");
    await settle();
    let dispatched = () => {};
    options.startTurn = async (_botId, threadId) => {
      started.push(threadId);
      if (started.length === 1) await new Promise<void>((resolve) => { dispatched = resolve; });
    };
    manager.close();
    boot();
    await settle();
    event("two", "writer");
    await settle();
    expect(started).toHaveLength(1);
    bots.scout = "ready";
    manager.botChanged();
    await vi.advanceTimersByTimeAsync(5);
    expect(started).toHaveLength(1);
    dispatched();
    await settle();
    await settle();
    expect(started).toHaveLength(2);
  });

  it("does nothing on a change while no run waits", async () => {
    const before = passes.mock.calls.length, timers = vi.getTimerCount();
    for (let change = 0; change < 200; change++) manager.botChanged();
    expect(vi.getTimerCount()).toBe(timers);
    await settle();
    expect(passes.mock.calls.length).toBe(before);
  });

  it("starts only the freed bot's run, and leaves another bot's waiting", async () => {
    bots.scout = bots.writer = "busy";
    event("one");
    event("two", "writer");
    await settle();
    bots.scout = "ready";
    manager.botChanged();
    await settle();
    expect(started).toHaveLength(1);
    expect(manager.listRuns().find((run) => run.botId === "writer")).toMatchObject({ status: "queued" });
  });

  it("waits for a person's turn in the conversation it continues, and for a message that waits there", async () => {
    event("one", "scout", true);
    await settle();
    end("thread-1");
    chatting.add("thread-1");
    event("two", "scout", true);
    await settle();
    manager.botChanged();
    await settle();
    expect(started).toEqual(["thread-1"]);
    chatting.delete("thread-1");
    manager.botChanged();
    await settle();
    expect(started).toHaveLength(2);
  });

  it("never starts a run that was cancelled while it waited, even as the bot frees", async () => {
    bots.scout = "busy";
    const { id } = event("one");
    await settle();
    bots.scout = "ready";
    manager.botChanged();
    await manager.cancelRun(id);
    await settle();
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
    expect(started).toEqual([]);
  });

  it("starts nothing once the scheduler stopped, and keeps the run for the next start", async () => {
    bots.scout = "busy";
    event("one");
    await settle();
    manager.botChanged();
    bots.scout = "ready";
    manager.stop();
    manager.botChanged();
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
    expect(started).toEqual([]);
    manager.close();
    boot();
    await settle();
    expect(started).toHaveLength(1);
  });
});
