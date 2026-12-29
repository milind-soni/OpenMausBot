import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, closeMessageSearch, insertMessage } from "./message-db.ts";
import { buildRecall, buildRecallAsync, scopedRecall } from "./recall.ts";
import { writeMemoryTopic } from "./workspace.ts";

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  for (const id of ["allowed", "private"]) {
    insertMessage(id, { id, at: 100, role: "user", kind: "text", text: "Mosaic travel invoice " + id });
    writeMemoryTopic(id, "travel.md", "Mosaic travel invoice note " + id);
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeMessageSearch();
  closeMessageDb();
});

const input = { botId: "allowed", message: "Mosaic travel invoice", threadIds: ["allowed"], label: (id: string) => id, author: () => "Alex" };

it("returns the same scoped passages without running either FTS lookup on the caller", async () => {
  const expected = buildRecall(input);
  expect(expected?.text).toContain("Alex:");
  expect(expected?.text).toContain("note allowed");
  expect(expected?.text).not.toContain("private");
  closeMessageDb();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  expect(await buildRecallAsync(input, () => true)).toEqual(expected);
  expect(prepare.mock.calls.filter(([sql]) => /(?:memory|messages)_fts MATCH/.test(sql))).toEqual([]);
});

it("keeps conversations out of memory-only turns", async () => {
  const room = { ...input, threadIds: [] };
  const expected = buildRecall(room);
  expect(expected?.conversations).toBe(0);
  expect(await buildRecallAsync(room, () => true)).toEqual(expected);
});

it("discards results when access changes before delivery", async () => {
  let allowed = true;
  const label = vi.fn(input.label);
  const reading = buildRecallAsync({ ...input, label }, () => allowed);
  allowed = false;
  expect(await reading).toBeNull();
  expect(label).not.toHaveBeenCalled();
});

it.each(["room", "memory", "readable"] as const)("checks %s access again after the worker yields", async change => {
  const bot = { id: "allowed", threadId: "current" };
  const rooms = new Map([["allowed", { threadId: "allowed", memberIds: ["allowed"], name: "room" }]]);
  const memoryIds = ["allowed"];
  let readable = true;
  const scope = () => ({ bot, rooms, memoryIds });
  const result = () => scopedRecall(input.message, scope, true, id => readable && id !== "current", input.label, input.author);
  expect((await result())?.text).toContain("Alex:");
  const pending = result();
  if (change === "room") rooms.clear();
  if (change === "memory") memoryIds[0] = "private";
  if (change === "readable") readable = false;
  expect(await pending).toBeNull();
});
