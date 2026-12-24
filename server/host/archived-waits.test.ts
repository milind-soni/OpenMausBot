import { describe, expect, it } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import type { StoreChange } from "../store.ts";
import { archivedThread, releaseArchivedWaits, startArchivedWaits, WAIT_THREAD_ENDED_REASON, watchArchivedWaits } from "./archived-waits.ts";

const tasks: Record<string, { threadId: string; archivedAt?: number }[]> = {
  ops: [{ threadId: "t-archived", archivedAt: 5 }, { threadId: "t-open" }],
};
const store = {
  botByThread: (threadId: string) => Object.keys(tasks).some((bot) => tasks[bot]!.some((task) => task.threadId === threadId)) ? { id: "ops" } : null,
  taskByThread: (botId: string, threadId: string) => tasks[botId]?.find((task) => task.threadId === threadId) ?? null,
  groupByThread: (threadId: string) => roomTasks.some((task) => task.threadId === threadId) ? { id: "room" } : undefined,
  groupTaskByThread: (_groupId: string, threadId: string) => roomTasks.find((task) => task.threadId === threadId),
};
const roomTasks: { threadId: string; archivedAt?: number }[] = [{ threadId: "t-room-archived", archivedAt: 7 }, { threadId: "t-room-open" }];
const node = (threadId: string, status: HandoffView["status"]) => ({ id: threadId, threadId, status }) as HandoffView;

describe("questions parked in an archived thread", () => {
  it("knows an archived thread from an open one and from a thread no bot owns", () => {
    expect(archivedThread(store, "t-archived")).toBe(true);
    expect(archivedThread(store, "t-open")).toBe(false);
    expect(archivedThread(store, "t-room")).toBe(false);
  });

  it("knows an archived room thread from an open one", () => {
    expect(archivedThread(store, "t-room-archived")).toBe(true);
    expect(archivedThread(store, "t-room-open")).toBe(false);
  });

  it("lets go of the question when its thread is archived, and leaves an open thread's question waiting", () => {
    const released: Array<[string, string]> = [];
    const coordinator = { active: () => [], releaseParkedIn: (threadId: string, reason: string) => { released.push([threadId, reason]); } };
    releaseArchivedWaits(store, coordinator, "t-open");
    expect(released).toEqual([]);
    releaseArchivedWaits(store, coordinator, "t-archived");
    expect(released).toEqual([["t-archived", WAIT_THREAD_ENDED_REASON]]);
  });

  it("at start, ends the questions already parked in archived threads, once per thread", () => {
    const released: string[] = [];
    const coordinator = {
      active: () => [node("t-archived", "waiting"), node("t-archived", "waiting"), node("t-open", "waiting"), node("t-archived", "running")],
      releaseParkedIn: (threadId: string) => { released.push(threadId); },
    };
    releaseArchivedWaits(store, coordinator);
    expect(released).toEqual(["t-archived"]);
  });

  it("watches archive writes: a bot thread's change checks that thread, a room's change checks every waiting thread", () => {
    const released: string[] = [];
    let listener: ((change: StoreChange) => void) | undefined;
    const coordinator = {
      active: () => [node("t-room-archived", "waiting"), node("t-open", "waiting")],
      releaseParkedIn: (threadId: string) => { released.push(threadId); },
    };
    const stop = watchArchivedWaits({ ...store, onChange: (next) => { listener = next; return () => { listener = undefined; }; } }, coordinator);
    listener!({ type: "bot", botId: "ops" });
    listener!({ type: "bot", botId: "ops", threadId: "t-open" });
    expect(released).toEqual([]);
    listener!({ type: "bot", botId: "ops", threadId: "t-archived" });
    listener!({ type: "group", groupId: "room" });
    expect(released).toEqual(["t-archived", "t-room-archived"]);
    stop();
    expect(listener).toBeUndefined();
  });

  it("starts at boot: sweeps the archived threads, then watches; nothing reads the coordinator before that", () => {
    const calls: string[] = [];
    let listener: ((change: StoreChange) => void) | undefined;
    const coordinator = {
      active: () => { calls.push("active"); return [node("t-archived", "waiting")]; },
      releaseParkedIn: (threadId: string) => { calls.push(threadId); },
    };
    const watched = { ...store, onChange: (next: (change: StoreChange) => void) => { listener = next; return () => { listener = undefined; }; } };
    expect(listener).toBeUndefined();
    startArchivedWaits(watched, coordinator);
    expect(calls).toEqual(["active", "t-archived"]);
    listener!({ type: "bot", botId: "ops", threadId: "t-archived" });
    expect(calls).toEqual(["active", "t-archived", "t-archived"]);
  });
});
