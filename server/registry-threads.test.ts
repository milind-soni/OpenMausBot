import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OwnedFile } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { commitRegistryChange } from "./registry-save.ts";
import { JsonRegistry } from "./registry-store.ts";
import { ownerChanged, saveThreadChange, threadAdded, threadChanged, threadsGone } from "./registry-threads.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";

/** structuredClone calls made by `run` as production makes them: without the test-mode check that copies every task. */
const clones = (run: () => void): number => {
  vi.stubEnv("VITEST", undefined);
  const spy = vi.spyOn(globalThis, "structuredClone");
  try { run(); return spy.mock.calls.length; } finally { spy.mockRestore(); vi.unstubAllEnvs(); }
};

describe("a registry change names its threads, and its rollback copies only what it edits", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });
  afterEach(() => flushLaterSaves());

  it("copies the record's fields and the touched tasks only, and puts both back on a failed save", () => {
    const tasks = Array.from({ length: 50 }, (_, i) => ({ threadId: `t${i}`, title: `Thread ${i}` }));
    const record = { name: "Bot", tasks };
    const fail = () => { throw new Error("disk full"); };
    expect(clones(() => expect(() => commitRegistryChange(record, "bots.json", "the thread", fail, () => { tasks[3]!.title = "Changed"; record.name = "Renamed"; }, undefined, [tasks[3]!])).toThrow())).toBe(2);
    expect(record.name).toBe("Bot");
    expect(tasks[3]!.title).toBe("Thread 3");
    const before = record.tasks;
    expect(clones(() => expect(() => commitRegistryChange(record, "bots.json", "the new thread", fail, () => { record.tasks = [{ threadId: "new", title: "New" }, ...record.tasks]; }, undefined, [])).toThrow())).toBe(1);
    expect(record.tasks).toBe(before);
    expect(clones(() => expect(() => commitRegistryChange(record, "bots.json", "anything", fail, () => {})).toThrow()), "no list: every task").toBe(51);
  });

  it("creates and deletes a thread of a bot with many threads without copying them, and rolls both back", () => {
    const store = new Store(REGISTRY_SELECTION);
    const bot = store.createBot({ name: "Many" }, { seedMessages: false });
    for (let i = 0; i < 200; i++) store.createTask(bot.id, `Thread ${i}`, false);
    expect(clones(() => store.createTask(bot.id, "One more", false))).toBeLessThan(10);
    const doomed = store.tasks(bot.id).at(-1)!.threadId;
    expect(clones(() => store.deleteTask(bot.id, doomed))).toBeLessThan(10);

    const onDisk = readFileSync(join(DATA_DIR, "bots.json"), "utf8"), list = store.bots.find((candidate) => candidate.id === bot.id)!.tasks, active = store.bots.find((candidate) => candidate.id === bot.id)!.threadId;
    vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.createTask(bot.id, "Lost", true)).toThrow();
    vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.deleteTasks(bot.id, list!.map((task) => task.threadId))).toThrow();
    expect(store.bots.find((candidate) => candidate.id === bot.id)!.tasks).toBe(list);
    expect(store.bots.find((candidate) => candidate.id === bot.id)!.threadId).toBe(active);
    expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toBe(onDisk);
  });

  it("fails a test when a change edits a thread its save does not name, and puts that thread back", () => {
    const tasks = [{ threadId: "a", title: "A" }, { threadId: "b", title: "B" }];
    const record = { name: "Bot", tasks };
    const save = vi.fn();
    expect(() => commitRegistryChange(record, "bots.json", "the thread", save, () => { tasks[0]!.title = "A2"; tasks[1]!.title = "B2"; }, undefined, [tasks[0]!]))
      .toThrow(/edited threads its save does not name \(b\)/);
    expect(save).not.toHaveBeenCalled();
    expect(tasks.map((task) => task.title)).toEqual(["A", "B"]);
    expect(() => commitRegistryChange(record, "bots.json", "the new thread", save, () => { record.tasks.unshift({ threadId: "c", title: "C" }); }, undefined, []))
      .toThrow(/edited the thread list in place/);
    expect(record.tasks.map((task) => task.threadId)).toEqual(["a", "b"]);
    expect(() => commitRegistryChange(record, "bots.json", "both", save, () => {
      tasks[0]!.title = "A2";
      tasks[1]!.title = "B2";
      record.tasks.unshift({ threadId: "c", title: "C" });
    }, undefined, [tasks[0]!])).toThrow(/edited the thread list in place/);
    expect(save).not.toHaveBeenCalled();
    expect(tasks.map((task) => task.title), "the unnamed edit is put back too").toEqual(["A", "B"]);
    expect(record.tasks.map((task) => task.threadId)).toEqual(["a", "b"]);
  });

  it("maps every change onto the JSON calls: the threads it names, or a deletion written now naming the owner's record", () => {
    const registry = new JsonRegistry();
    const internals = registry as unknown as { name: (...args: unknown[]) => void; save: (...args: unknown[]) => void };
    const name = vi.spyOn(internals, "name"), save = vi.spyOn(internals, "save"), write = vi.fn();
    const task = { threadId: "a" };
    saveThreadChange(registry, { kind: "bot", id: "b" }, threadChanged(task), "pass", write);
    saveThreadChange(registry, { kind: "group", id: "g" }, threadAdded(task), "now", write);
    saveThreadChange(registry, { kind: "bot", id: "b" }, threadsGone(["a", "c"]), "later", write);
    saveThreadChange(registry, { kind: "bot", id: "b" }, ownerChanged, "now", write);
    expect(name.mock.calls.map(([owner, threadIds]) => [(owner as { id: string }).id, threadIds])).toEqual([["b", ["a"]], ["g", ["a"]], ["b", []], ["b", undefined]]);
    expect(save.mock.calls.map(([owner, durability]) => [(owner as { id: string }).id, durability])).toEqual([["b", "pass"], ["g", "now"], ["b", "now"], ["b", "now"]]);
    expect(() => saveThreadChange(registry, { kind: "group", id: "g" }, threadChanged(task), "later", write)).toThrow(/never deferred/);
    flushLaterSaves();
    expect(write).toHaveBeenCalledTimes(4);
  });
});
