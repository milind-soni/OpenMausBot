import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { admit } from "./admission.ts";
import { DATA_DIR } from "./config.ts";
import { Store } from "./store.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";
import { busyThreads, taskIn } from "./thread-lookup.ts";

const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
type Task = { threadId: string; busy?: boolean; archivedAt?: number };
const find = (tasks: readonly Task[] | undefined, threadId: string) => tasks?.find((task) => task.threadId === threadId);
/** The capacity count as it was: a lookup by id for every thread. */
const countBefore = (tasks: readonly Task[], claimed: { has(threadId: string): boolean }, counts: (task: Task) => boolean) =>
  tasks.filter((task) => (find(tasks, task.threadId)?.busy === true || claimed.has(task.threadId)) && counts(task)).length;

describe("taskIn", () => {
  it("returns what find returns: hits, misses, repeated ids, and no list", () => {
    const tasks: Task[] = [{ threadId: "a" }, { threadId: "b", busy: true }, { threadId: "a", busy: true }, { threadId: "c", archivedAt: 1 }];
    for (const id of ["a", "b", "c", "missing", ""]) expect(taskIn(tasks, id)).toBe(find(tasks, id));
    expect(taskIn(tasks, "a")).toBe(tasks[0]);
    expect(taskIn(undefined, "a")).toBeUndefined();
    expect(taskIn([], "a")).toBeUndefined();
  });

  it("stays right while the list is edited in place", () => {
    const tasks: Task[] = Array.from({ length: 20 }, (_, i) => ({ threadId: `t${i}` }));
    const ids = () => [...tasks.map((task) => task.threadId), "t-new", "t-gone", "t5", "t0"];
    const same = () => { for (const id of ids()) expect(taskIn(tasks, id)).toBe(find(tasks, id)); };
    same();
    tasks.unshift({ threadId: "t-new" }); same();
    tasks.splice(5, 3); same();
    tasks.push({ threadId: "t-gone" }); same();
    tasks.pop(); same();
    tasks[2] = { threadId: "t-replaced" }; same();
    tasks[4]!.threadId = "t-renamed"; same();
    tasks.reverse(); same();
    tasks.sort((a, b) => a.threadId.localeCompare(b.threadId)); same();
    tasks.length = 3; same();
    tasks.unshift({ threadId: tasks[2]!.threadId, busy: true }); same();
  });
});

describe("busyThreads", () => {
  it("counts as the per-thread lookup did: busy, claimed, archived, missing and repeated threads", () => {
    const tasks: Task[] = [
      { threadId: "idle" },
      { threadId: "busy", busy: true },
      { threadId: "claimed" },
      { threadId: "archived-busy", busy: true, archivedAt: 1 },
      { threadId: "archived-idle", archivedAt: 1 },
      { threadId: "repeat" },
      { threadId: "repeat", busy: true },
      { threadId: "repeat-busy", busy: true },
      { threadId: "repeat-busy" },
      { threadId: "lane", busy: true },
    ];
    const claimed = new Set(["claimed", "missing-claim"]);
    const filters: ((task: Task) => boolean)[] = [() => true, () => false, (task) => task.threadId !== "lane", (task) => task.archivedAt === undefined];
    for (const counts of filters) expect(busyThreads(tasks, claimed, counts)).toBe(countBefore(tasks, claimed, counts));
    expect(busyThreads(tasks, claimed, () => true)).toBe(6);
    expect(busyThreads([], claimed, () => true)).toBe(0);
  });
});

describe("a bot with thousands of threads", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("checks its capacity in well under 50 ms, with the same answer as before", () => {
    const made = new Store(selection).createBot({ name: "Webhook runner" });
    const registry = readRegistry(DATA_DIR);
    const bots = registry.bots;
    const stored = bots.find((bot: { id: string }) => bot.id === made.id);
    const now = Date.now();
    for (let i = 0; i < 10_000; i++) {
      stored.tasks.push({ threadId: `run-${i}`, title: `Run ${i}`, createdAt: now - i, updatedAt: now - i, resumeCursors: {}, ...(i % 3 === 0 ? { archivedAt: now } : {}) });
    }
    writeRegistry(DATA_DIR, { bots });
    const store = new Store(selection);
    const tasks = store.tasks(made.id);
    expect(tasks.length).toBeGreaterThan(10_000);
    // Busy is a running turn's flag, which loading clears.
    for (let i = 0; i < 10_000; i += 997) store.taskByThread(made.id, `run-${i}`)!.busy = true;
    const claimed = new Set(["run-5", "run-6", "not-a-thread"]);
    const counts = (task: Task) => task.threadId !== "run-6";
    // What botAtThreadCapacity and unattendedDispatchState do with the count, timed whole.
    const check = () => admit("unattended", {}, { botPresent: true, atCapacity: busyThreads(store.tasks(made.id), claimed, counts) >= 3, groupTurn: false });
    check();
    const started = performance.now();
    for (let i = 0; i < 10; i++) check();
    const each = (performance.now() - started) / 10;
    expect(each).toBeLessThan(50);
    expect(busyThreads(tasks, claimed, counts)).toBe(tasks.filter((task) => (store.taskByThread(made.id, task.threadId)?.busy === true || claimed.has(task.threadId)) && counts(task)).length);
    expect(busyThreads(tasks, claimed, counts)).toBe(12); // eleven busy, and run-5 claimed
    expect(check()).toMatchObject({ action: "refuse" });
    // A lookup by id no longer scans the list: ten thousand of them stay well under 50 ms.
    const looked = performance.now();
    for (let i = 0; i < 10_000; i++) store.taskByThread(made.id, `run-${i}`);
    expect(performance.now() - looked).toBeLessThan(50);
    expect(store.taskByThread(made.id, "run-9999")?.threadId).toBe("run-9999");
    expect(store.taskByThread(made.id, "not-a-thread")).toBeUndefined();
  });
});
