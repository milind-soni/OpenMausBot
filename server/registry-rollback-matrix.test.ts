// Every Store call whose rollback copy is narrowed (server/registry-save.ts, server/registry-threads.ts), with its save
// failing at each point of the write (server/testing/registry-faults.ts): memory must be exactly as before the call,
// key order included, and the files unchanged unless the failure came after the rename had already replaced one.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { OwnedFile } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { RegistrySaveError } from "./registry-save.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { pinRegistryClock, REGISTRY_SELECTION } from "./testing/registry-diff.ts";
import { installRegistryFaults, registryFaults } from "./testing/registry-faults.ts";

type Setup = { store: Store; botId: string; roomId: string; dmId: string };

function fresh(): Setup {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  const store = new Store(REGISTRY_SELECTION);
  const bot = store.createBot({ name: "M", cwd: "/bot/cwd" }, { seedMessages: false });
  const other = store.createBot({ name: "N" }, { seedMessages: false });
  for (let i = 0; i < 4; i++) store.createTask(bot.id, `T${i}`, i === 2);
  const tasks = store.tasks(bot.id);
  store.patchTask(bot.id, tasks[0]!.threadId, { surface: "cloud", surfaceSource: "auto", unread: true } as never);
  store.patchTask(bot.id, tasks[1]!.threadId, { surface: "local", surfaceSource: "auto", pinned: true } as never);
  store.patchTask(bot.id, tasks[3]!.threadId, { heldUnread: true, unread: true } as never);
  const room = store.createGroup("Room", [bot.id, other.id]);
  for (let i = 0; i < 3; i++) store.createGroupTask(room.id, i === 2 ? "New task" : `R${i}`, i === 1);
  store.markGroupThreadUnread(room.id, store.groupTasks(room.id)[0]!.threadId, true);
  const dm = store.createGroup("DM", [bot.id], true);
  flushLaterSaves();
  return { store, botId: bot.id, roomId: room.id, dmId: dm.id };
}

const botTasks = (s: Setup) => s.store.tasks(s.botId);
const roomTasks = (s: Setup) => s.store.groupTasks(s.roomId);
const activeBotThread = (s: Setup) => s.store.bots.find((bot) => bot.id === s.botId)!.threadId;
const activeRoomThread = (s: Setup) => s.store.groups.find((group) => group.id === s.roomId)!.threadId;
const say = (s: Setup, threadId: string) => s.store.appendMessage(threadId, { kind: "text", role: "user", text: "fork me" });

/** Each site: what it needs first (outside the measured call), and the call. */
const SITES: Record<string, { before?: (s: Setup) => void; run: (s: Setup) => unknown }> = {
  "clearAutoSurfacePins": { run: (s) => s.store.clearAutoSurfacePins(s.botId, "vm" as never) },
  "readThreads, held and archived ones among them": {
    before: (s) => { s.store.patchTask(s.botId, botTasks(s)[1]!.threadId, { unread: true, archivedAt: 5, archiveReadId: "a1" } as never); },
    run: (s) => s.store.readThreads(s.botId, new Map(botTasks(s).map((task) => [task.threadId, { lastReadMessageId: "m1" }]))),
  },
  "deleteTasks, every thread (opens a fresh one)": { run: (s) => s.store.deleteTasks(s.botId, botTasks(s).map((task) => task.threadId)) },
  "deleteTasks, the active thread": { run: (s) => s.store.deleteTasks(s.botId, [activeBotThread(s)]) },
  "deleteTask": { run: (s) => s.store.deleteTask(s.botId, botTasks(s)[3]!.threadId) },
  "createTask, activated": { run: (s) => s.store.createTask(s.botId, "New", true) },
  "forkTask": { before: (s) => { say(s, botTasks(s)[0]!.threadId); }, run: (s) => s.store.forkTask(s.botId, botTasks(s)[0]!.threadId, undefined) },
  "switchTask": { run: (s) => s.store.switchTask(s.botId, botTasks(s)[3]!.threadId) },
  "patchTask, the active thread": { run: (s) => s.store.patchTask(s.botId, activeBotThread(s), { unread: true, title: "P" } as never) },
  "pinTaskCwd": { run: (s) => s.store.pinTaskCwd(s.botId, botTasks(s)[1]!.threadId, "/fallback") },
  "pinTaskCwd, none": { run: (s) => s.store.pinTaskCwd(s.botId, botTasks(s)[1]!.threadId, "/fallback", { none: true }) },
  "unpinTaskCwd": { before: (s) => { s.store.pinTaskCwd(s.botId, botTasks(s)[1]!.threadId, "/fallback"); }, run: (s) => s.store.unpinTaskCwd(botTasks(s)[1]!.threadId) },
  "deleteGroupTasks, the active thread": { run: (s) => s.store.deleteGroupTasks(s.roomId, [activeRoomThread(s)]) },
  "deleteGroupTasks, an unread thread": { run: (s) => s.store.deleteGroupTasks(s.roomId, [roomTasks(s)[0]!.threadId]) },
  "createGroupTask, activated": { run: (s) => s.store.createGroupTask(s.roomId, "New room thread", true) },
  "forkGroupTask": { before: (s) => { say(s, roomTasks(s)[2]!.threadId); }, run: (s) => s.store.forkGroupTask(s.roomId, roomTasks(s)[2]!.threadId, undefined) },
  "switchGroupTask": { run: (s) => s.store.switchGroupTask(s.roomId, roomTasks(s)[2]!.threadId) },
  "patchGroupTask": { run: (s) => s.store.patchGroupTask(s.roomId, roomTasks(s)[0]!.threadId, { title: "x", pinned: true, archivedAt: 5 }) },
  "titleGroupTaskFromFirstMessage": { run: (s) => s.store.titleGroupTaskFromFirstMessage(s.roomId, "Hello there", roomTasks(s).find((task) => task.title === "New task")!.threadId) },
  "markGroupThreadUnread, read": { run: (s) => s.store.markGroupThreadUnread(s.roomId, roomTasks(s)[0]!.threadId, false) },
  "pinGroupCwd, a direct chat": { run: (s) => s.store.pinGroupCwd(s.dmId) },
  "pinGroupCwd, the active thread": { run: (s) => s.store.pinGroupCwd(s.roomId) },
  "pinGroupCwd, another thread": { run: (s) => s.store.pinGroupCwd(s.roomId, roomTasks(s)[0]!.threadId) },
};
const FAULTS = ["write", "open", "fsync", "rename", "renamed"] as const;
const registryText = () => readFileSync(join(DATA_DIR, "bots.json"), "utf8") + readFileSync(join(DATA_DIR, "groups.json"), "utf8");

describe("a failed registry save leaves memory exactly as before, at every narrowed call and every point of the write", () => {
  let uninstall = () => {};
  beforeAll(() => { uninstall = installRegistryFaults(); });
  afterAll(() => uninstall());

  for (const [name, site] of Object.entries(SITES)) {
    for (const fault of FAULTS) {
      it(`${name}, failing at ${fault}`, () => {
        const clock = pinRegistryClock();
        try {
          const s = fresh();
          site.before?.(s);
          flushLaterSaves();
          clock.tick();
          const memory = JSON.stringify([s.store.bots, s.store.groups]), disk = registryText();
          const write = fault === "write" ? vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(() => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }) : null;
          registryFaults.armed = fault === "write" ? null : fault;
          let thrown: unknown;
          try { site.run(s); } catch (error) { thrown = error; } finally { write?.mockRestore(); registryFaults.armed = null; }
          expect(thrown, "the call saves, so the failure reaches it").toBeInstanceOf(RegistrySaveError);
          expect(JSON.stringify([s.store.bots, s.store.groups])).toBe(memory);
          if (fault !== "renamed") expect(registryText()).toBe(disk);
        } finally {
          clock.restore();
        }
      });
    }
  }
});
