import { readFileSync, rmSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { batchSaves } from "./save-batch.ts";
import { Store, toWireGroupTask, toWireTask } from "./store.ts";

const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

it("binds read recovery to one bot archive even when the timestamp repeats", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  const task = store.patchTask(bot.id, bot.threadId, { archivedAt: 20, archiveReadId: "first" })!;
  expect(toWireTask(task, selection())).not.toHaveProperty("archiveReadId");
  const next = new Store(selection);
  expect(next.taskByThread(bot.id, bot.threadId)).toHaveProperty("archiveReadId", "first");
  next.switchTaskModel(bot.id, bot.threadId, selection(), false, false, { archivedAt: undefined });
  next.patchTask(bot.id, bot.threadId, { archivedAt: 20 });
  expect(next.taskByThread(bot.id, bot.threadId)?.archiveReadId).toBeUndefined();
  expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.archiveReadId).toBeUndefined();
});

it("persists room recovery across unrelated edits but drops it on reopen", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  const room = store.createGroup("Room", [bot.id]);
  const thread = store.createGroupTask(room.id)!;
  store.patchGroupTask(room.id, thread.threadId, { archivedAt: 20, archiveReadId: "first" });
  store.patchGroupTask(room.id, thread.threadId, { title: "Renamed" });
  const next = new Store(selection);
  expect(next.groupTaskByThread(room.id, thread.threadId)).toHaveProperty("archiveReadId", "first");
  expect(toWireGroupTask(next.groupTaskByThread(room.id, thread.threadId)!)).not.toHaveProperty("archiveReadId");
  next.patchGroupTask(room.id, thread.threadId, { archivedAt: null });
  next.patchGroupTask(room.id, thread.threadId, { archivedAt: 20 });
  expect(new Store(selection).groupTaskByThread(room.id, thread.threadId)).not.toHaveProperty("archiveReadId");
});

it("commits the archive before a batched caller can apply reads and invalidates it on a new ask", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  batchSaves(() => {
    store.patchTask(bot.id, bot.threadId, { archivedAt: 20, archiveReadId: "archive-in-batch" });
    expect(readFileSync(DATA_DIR + "/bots.json", "utf8").includes("archive-in-batch")).toBe(true);
  });
  store.setTaskAskedAt(bot.id, bot.threadId, 21, { reopen: true });
  expect(new Store(selection).taskByThread(bot.id, bot.threadId)).not.toHaveProperty("archiveReadId");
});

it("invalidates archive recovery when the same bot message is marked unread again", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  const mark = { unread: true, heldUnread: "same" };
  store.patchTask(bot.id, bot.threadId, mark);
  store.patchTask(bot.id, bot.threadId, { archivedAt: 20, archiveReadId: "old" });
  batchSaves(() => {
    store.patchTask(bot.id, bot.threadId, mark);
    expect(readFileSync(DATA_DIR + "/bots.json", "utf8")).not.toContain('"archiveReadId"');
  });
  const task = new Store(selection).taskByThread(bot.id, bot.threadId);
  expect(task).toMatchObject(mark);
  expect(task?.archiveReadId).toBeUndefined();
});

it("invalidates room recovery on a repeat manual mark but not an incoming message", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  const room = store.createGroup("Room", [bot.id]);
  store.markGroupThreadUnread(room.id, room.threadId, true, undefined, true);
  store.patchGroupTask(room.id, room.threadId, { archivedAt: 20, archiveReadId: "old" });
  store.markGroupThreadUnread(room.id, room.threadId, true);
  expect(store.groupTaskByThread(room.id, room.threadId)?.archiveReadId).toBe("old");
  store.markGroupThreadUnread(room.id, room.threadId, true, undefined, true);
  const task = new Store(selection).groupTaskByThread(room.id, room.threadId);
  expect(task).toMatchObject({ unread: true, manualUnread: true });
  expect(task?.archiveReadId).toBeUndefined();
});

it("flushes the private cursor before marking archive inbox copies seen", () => {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" });
  store.patchTask(bot.id, bot.threadId, { archivedAt: 20, archiveReadId: "pending" });
  batchSaves(() => {
    store.patchTask(bot.id, bot.threadId, { unread: false, lastReadMessageId: "archive-cursor" });
    expect(readFileSync(DATA_DIR + "/bots.json", "utf8")).toContain("archive-cursor");
  });
});
