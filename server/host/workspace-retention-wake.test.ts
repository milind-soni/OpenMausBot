import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store, type TaskRecord } from "../store.ts";
import { sweepTaskWorkspaceBuildFolders } from "../task-workspace-retention.ts";
import { startUpkeep } from "./start-upkeep.ts";

vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>() }));

let root: string;
const now = Date.parse("2026-01-31T12:00:00Z");
const OLD = now - 30 * 86_400_000;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "omb-retention-wake-"));
  // The daily background interval is irrelevant to one startup pass; immediate callbacks and filesystem IO stay real.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function fixture(store?: Store) {
  const bot = store?.createBot({ name: "Retained workspace" });
  const task = bot ? store!.taskByThread(bot.id, bot.threadId)!
    : { threadId: "thread", unread: false } as TaskRecord;
  Object.assign(task, { createdAt: OLD, updatedAt: OLD });
  const paths = ["a", "b"].map((name) => join(root, bot?.id ?? "bot", task.threadId, name, "node_modules"));
  for (const path of paths) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "dependency.js"), "module.exports = 1;");
  }
  let busy = false, handoff = false;
  let firstCheck!: () => void;
  const checked = new Promise<void>((resolve) => { firstCheck = resolve; });
  let finish!: (paths: string[]) => void, fail!: (error: unknown) => void;
  const done = new Promise<string[]>((resolve, reject) => { finish = resolve; fail = reject; });
  const start = () => startUpkeep({
    bots: () => store?.bots ?? [{ id: "bot", tasks: [task] }],
    retentionDays: () => null,
    busy: () => { firstCheck(); return busy; },
    openDirectHandoff: () => handoff,
    cleanupPartials: () => 0,
    workspaceRetention: () => true,
    sweepWorkspaces: async (candidates) => {
      try {
        const removed = await sweepTaskWorkspaceBuildFolders(candidates, 14, now, root);
        finish(removed);
        return removed;
      } catch (error) { fail(error); throw error; }
    },
  });
  return { bot, task, paths, checked, done, start, wake: () => { busy = true; }, handOff: () => { handoff = true; } };
}

it.each(["busy", "unread", "recent", "handoff"] as const)("keeps an opted-in workspace that becomes %s during the startup yield", async (reason) => {
  const f = fixture();
  f.start();
  await f.checked;
  if (reason === "busy") f.wake();
  else if (reason === "unread") f.task.unread = true;
  else if (reason === "recent") f.task.updatedAt = now;
  else f.handOff();
  expect(await f.done).toEqual([]);
  for (const path of f.paths) expect(existsSync(join(path, "dependency.js"))).toBe(true);
});

it("keeps the remaining dependency tree when the thread wakes during the first removal", async () => {
  const f = fixture();
  const remove = fs.rm;
  let removals = 0;
  vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    await remove(path, options);
    if (++removals === 1) f.wake();
  });
  f.start();
  const removed = await f.done;
  expect(removed).toHaveLength(1);
  expect(fs.rm).toHaveBeenCalledTimes(1);
  const remaining = f.paths.find((path) => !removed.includes(path))!;
  expect(existsSync(join(remaining, "dependency.js"))).toBe(true);
});

it("still removes both dependency trees when the opted-in thread stays idle", async () => {
  const f = fixture();
  f.start();
  expect((await f.done).sort()).toEqual(f.paths.sort());
  for (const path of f.paths) expect(existsSync(path)).toBe(false);
});

it.each(["unread", "recent"] as const)("reads the %s state from a task replaced by the real Store model update", async (reason) => {
  const store = new Store(() => ({ instanceId: "fixture", model: "original" }));
  const f = fixture(store);
  f.start();
  await f.checked;
  store.applyModelDefault(f.bot!.id, { instanceId: "fixture", model: "updated" });
  const current = store.taskByThread(f.bot!.id, f.task.threadId)!;
  expect(current).not.toBe(f.task);
  if (reason === "unread") store.patchTask(f.bot!.id, f.task.threadId, { unread: true });
  else store.appendMessage(f.task.threadId, { role: "user", kind: "text", text: "Resume this work." });
  expect(f.task.unread).toBeFalsy();
  expect(f.task.updatedAt).toBe(OLD);
  expect(await f.done).toEqual([]);
  for (const path of f.paths) expect(existsSync(join(path, "dependency.js"))).toBe(true);
});
