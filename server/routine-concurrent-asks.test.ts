import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { claudeAsks } from "./drivers/claude-asks.ts";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T08:00:00Z");
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});

async function harness(timeoutMs = 15 * MINUTE) {
  const directory = mkdtempSync(join(tmpdir(), "omb-routine-asks-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let now = START;
  const interrupted = vi.fn(async () => {});
  const options: RoutineManagerOptions = {
    file: join(directory, "routines.json"), now: () => now,
    botState: () => "ready", createTask: () => ({ threadId: "routine-thread" }),
    startTurn: async () => {}, interruptTurn: interrupted,
  };
  const manager = new RoutineManager(options);
  cleanup.push(() => manager.close());
  const routine = manager.create({ name: "Concurrent requests", botId: "maus-1", prompt: "Read two sources", timeoutMinutes: 10,
    schedule: { type: "daily", time: "23:59", weekdays: [1] } });
  manager.runNow(routine.id);
  await manager.tick();
  expect(manager.listRuns()[0]?.status).toBe("running");
  let sequence = 0;
  let connected = true;
  const eventBase = () => ({ eventId: `event-${++sequence}`, provider: "claude", threadId: "routine-thread", createdAt: new Date(now).toISOString() });
  const opened: Array<RuntimeEvent & { type: "request.opened" }> = [];
  // The driver's actual ask manager can hold several SDK requests at once. Forward its callbacks to
  // RoutineManager in the same request.opened/request.resolved shape that claude.ts emits.
  const asks = claudeAsks({
    timeoutMs,
    onAsk: (ask) => {
      const event = { ...eventBase(), type: "request.opened" as const, requestId: ask.id, requestType: ask.kind,
        tool: ask.tool, summary: ask.kind === "question" ? String(ask.input.question) : ask.tool };
      opened.push(event); if (connected) manager.handleRuntimeEvent(event);
    },
    onResolve: (answer) => connected && manager.handleRuntimeEvent({ ...eventBase(), type: "request.resolved", requestId: answer.id,
      behavior: answer.behavior, source: answer.source }),
  });
  cleanup.push(() => asks.close());
  return { manager, options, asks, opened, interrupted, eventBase, disconnect: () => { connected = false; }, at: (minutes: number) => { now = START + minutes * MINUTE; } };
}

describe("routine waits with overlapping engine requests", () => {
  it.each(["first", "second"] as const)("keeps waiting when the %s request resolves and counts the shared interval once", async (order) => {
    const h = await harness();
    h.at(1);
    const permission = h.asks.ask("permission", "Read", {}, undefined, "first");
    h.at(2);
    const question = h.asks.ask("question", "ask_user", { question: "Which account?" }, undefined, "second");
    h.at(3);
    h.asks.answer(order, order === "first" ? "allow" : "answer", "Main");
    const remaining = order === "first" ? "second" : "first";
    expect(h.asks.has(remaining)).toBe(true);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "waiting", asked: { requestId: remaining, since: START + MINUTE },
      attention: order === "first" ? "Which account?" : "Waiting for your approval for “Read”" });

    h.at(12); await h.manager.tick();
    expect(h.manager.listRuns()[0]?.status).toBe("waiting");
    expect(h.interrupted).not.toHaveBeenCalled();
    h.at(13);
    h.asks.answer(remaining, remaining === "first" ? "allow" : "answer", "Main");
    await Promise.all([permission, question]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", waitedMs: 12 * MINUTE });
    expect(h.manager.listRuns()[0]).not.toHaveProperty("asked");
    h.at(21); await h.manager.tick();
    expect(h.manager.listRuns()[0]?.status).toBe("running");
    h.at(22); await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "failed", error: "Stopped after reaching the 10-minute run limit" });
  });

  it("stops for a permission timeout even while an earlier question is still open", async () => {
    const h = await harness(100);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.at(1);
    const question = h.asks.ask("question", "ask_user", { question: "Which account?" }, undefined, "question");
    h.at(2);
    const permission = h.asks.ask("permission", "WebSearch", {}, undefined, "permission");
    h.at(17);
    await vi.advanceTimersByTimeAsync(100);
    await expect(permission).resolves.toMatchObject({ behavior: "deny", source: "timeout" });
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "failed", waitedMs: 16 * MINUTE,
      error: "Stopped: nobody answered the approval to use WebSearch" });
    expect(h.manager.listRuns()[0]).not.toHaveProperty("asked");
    expect(h.interrupted).toHaveBeenCalledTimes(1);
    h.asks.close(); await question;
  });

  it("ignores a replayed opening and an unrelated resolution without losing the active wait", async () => {
    const h = await harness();
    h.at(1);
    const permission = h.asks.ask("permission", "Read", {}, undefined, "permission");
    h.at(2);
    h.manager.handleRuntimeEvent({ ...h.opened[0]!, ...h.eventBase() });
    h.at(3);
    h.manager.handleRuntimeEvent({ ...h.eventBase(), type: "request.resolved", requestId: "another-request", behavior: "allow", source: "user" });
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "waiting", asked: { requestId: "permission", since: START + MINUTE } });
    h.at(4); h.asks.answer("permission", "allow"); await permission;
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", waitedMs: 3 * MINUTE });
    expect(h.manager.listRuns()[0]).not.toHaveProperty("asked");
  });

  it("settles the shared wait once at turn end and ignores the engine's later drain", async () => {
    const h = await harness();
    h.at(1); const first = h.asks.ask("question", "ask_user", { question: "First?" }, undefined, "first");
    h.at(2); const second = h.asks.ask("question", "ask_user", { question: "Second?" }, undefined, "second");
    h.at(3); h.manager.handleRuntimeEvent({ ...h.eventBase(), type: "turn.completed", ok: true });
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "completed", waitedMs: 2 * MINUTE });
    expect(h.manager.listRuns()[0]).not.toHaveProperty("asked");
    h.asks.close(); await Promise.all([first, second]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "completed", waitedMs: 2 * MINUTE });
  });

  it("matches an identified answer before falling back to an older request without an ID", async () => {
    const h = await harness();
    h.at(1);
    h.manager.handleRuntimeEvent({ ...h.eventBase(), type: "request.opened", requestType: "question", tool: "ask_user", summary: "Legacy question?" });
    h.at(2); const permission = h.asks.ask("permission", "Read", {}, undefined, "identified");
    h.at(3); h.asks.answer("identified", "allow"); await permission;
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "waiting", attention: "Legacy question?", asked: { since: START + MINUTE } });
    h.at(4);
    h.manager.handleRuntimeEvent({ ...h.eventBase(), type: "request.resolved", requestId: "legacy-answer", behavior: "answer", source: "user" });
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", waitedMs: 3 * MINUTE });
    expect(h.manager.listRuns()[0]).not.toHaveProperty("asked");
  });

  it("preserves the shared wait through a saved request change and clears it when the manager restarts", async () => {
    const h = await harness();
    h.at(1); const first = h.asks.ask("question", "ask_user", { question: "First?" }, undefined, "first");
    h.at(2); const second = h.asks.ask("question", "ask_user", { question: "Second?" }, undefined, "second");
    h.at(3); h.asks.answer("first", "answer", "Yes"); await first;
    h.manager.close();
    expect(JSON.parse(readFileSync(h.options.file!, "utf8")).runs[0]).toMatchObject({ status: "waiting", asked: { requestId: "second", since: START + MINUTE } });
    h.disconnect(); h.asks.close(); await second;
    h.options.hasPendingDelegations = () => true;
    h.at(4);
    const restarted = new RoutineManager(h.options); cleanup.push(() => restarted.close());
    expect(restarted.listRuns()[0]).toMatchObject({ status: "waiting", waitedMs: 3 * MINUTE });
    expect(restarted.listRuns()[0]).not.toHaveProperty("asked");
    h.at(12); await restarted.tick();
    expect(restarted.listRuns()[0]?.status).toBe("waiting");
    h.at(13); await restarted.tick();
    expect(restarted.listRuns()[0]).toMatchObject({ status: "failed", error: "Stopped after reaching the 10-minute run limit" });
  });
});
