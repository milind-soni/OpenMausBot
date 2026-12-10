import { mkdirSync, rmSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { activeThreadRows } from "../registry-dual.ts";
import { flushLaterSaves } from "../save-batch.ts";
import { Store } from "../store.ts";
import { REGISTRY_SELECTION } from "../testing/registry-diff.ts";

const env = { ...process.env };
afterAll(() => { process.env = env; });

function storeWithThreads(check: string) {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  process.env.OMB_THREAD_ROWS = "shadow";
  process.env.OMB_THREAD_ROWS_CHECK = check;
  const store = new Store(REGISTRY_SELECTION);
  const bot = store.createBot({ name: "Ada" }, { seedMessages: false });
  for (let i = 0; i < 3; i++) store.createTask(bot.id, `T${i}`, false);
  flushLaterSaves();
  return { store, botId: bot.id, tasks: store.tasks(bot.id) };
}

describe("the naming check (check 2) and its trace mode", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // A save the last test left failing is tried again at each flush: let it go with the last test's store.
    activeThreadRows()?.retire();
    flushLaterSaves();
    (globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures?.splice(0);
  });

  it("throws when a save that names one thread carries a change to another, and names the save's thread and field", () => {
    const { store, botId, tasks } = storeWithThreads("1");
    (tasks[2] as { title?: string }).title = "changed in place, never named";
    store.addTaskUsage(botId, tasks[0]!.threadId, { input: 1, output: 1, costUsd: null });
    flushLaterSaves(); // a deferred save only logs its failure; the check's own list fails the test
    const failures = (globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures!.splice(0);
    expect(failures.join("\n")).toMatch(new RegExp(`thread ${tasks[2]!.threadId} of bot ${botId} \\(title\\).*OMB_THREAD_ROWS_CHECK=trace`));
  });

  it("in trace mode, prints the line that made the change", () => {
    const { store, botId, tasks } = storeWithThreads("trace");
    const task = tasks[1] as { title?: string };
    task.title = "changed in place, never named"; // this line is the one the error must point at
    store.addTaskUsage(botId, tasks[0]!.threadId, { input: 1, output: 1, costUsd: null });
    flushLaterSaves();
    const message = (globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures!.splice(0).join("\n");
    expect(message).toMatch(/title was set at:\n\s+at .*thread-rows[\\/]checks\.test\.ts:\d+/);
    expect(structuredClone(task), "a traced thread still clones").toMatchObject({ title: "changed in place, never named" });
  });

  it("stays quiet for a save that names everything it changed", () => {
    const { store, botId, tasks } = storeWithThreads("trace");
    store.renameTask(botId, tasks[1]!.threadId, "Named");
    store.addTaskUsage(botId, tasks[0]!.threadId, { input: 1, output: 1, costUsd: null });
    flushLaterSaves();
    expect((globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures ?? []).toEqual([]);
  });
});
