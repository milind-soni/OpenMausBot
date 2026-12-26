// A real Store on a hand-flipped folder (docs/design/threads-in-sqlite.md, section 4 (c2)): everything a person does
// to conversations survives a restart, and a conversation change never rewrites bots.json.
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeFlippedRegistry, activeThreadRows, closeThreadRows, threadRowsHealth } from "./registry-dual.ts";
import { folderState } from "./registry-state.ts";
import { persistedBots, persistedGroups } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import type { IncomingMessage, ServerResponse } from "node:http";

import { listPagedThreads } from "./thread-paging.ts";
import { createThreadPagesHost } from "./host/thread-pages-host.ts";
import { handFlip, rowsOf } from "./testing/flipped-folder.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";

const botsFile = () => readFileSync(join(DATA_DIR, "bots.json"), "utf8");
const persisted = (store: Store) => JSON.parse(JSON.stringify({ bots: persistedBots(store.bots), groups: persistedGroups(store.groups) })) as unknown;

/** A Store with two bots, several threads and a room, saved the unflipped way, then flipped by hand. */
function flippedStore(): { store: Store; before: unknown } {
  const first = new Store(REGISTRY_SELECTION);
  const ada = first.createBot({ name: "Ada" }, { seedMessages: false });
  const sol = first.createBot({ name: "Sol" }, { seedMessages: false });
  for (let i = 0; i < 4; i++) first.createTask(ada.id, `Ada ${i}`, false);
  first.createTask(sol.id, "Sol 0", false);
  const room = first.createGroup("Room", [ada.id, sol.id]);
  first.createGroupTask(room.id, "Room 0", false);
  flushLaterSaves();
  const before = persisted(first);
  activeThreadRows()?.retire();
  closeThreadRows();
  closeMessageDb();
  for (const name of readdirSync(DATA_DIR)) if (name.startsWith("registry.db")) rmSync(join(DATA_DIR, name));
  handFlip(DATA_DIR);
  expect(folderState(DATA_DIR).flipped).toBe(true);
  return { store: new Store(REGISTRY_SELECTION), before };
}

function restart(): Store {
  flushLaterSaves();
  closeThreadRows();
  closeMessageDb();
  return new Store(REGISTRY_SELECTION);
}

describe("a real Store on a hand-flipped folder", () => {
  beforeEach(() => {
    closeThreadRows();
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("keeps the original archive identity for bot and room recovery across restart", () => {
    const { store } = flippedStore();
    const bot = store.bots[0]!, room = store.groups[0]!;
    store.switchTaskModel(bot.id, bot.threadId, REGISTRY_SELECTION(), false, false, { archivedAt: 20, archiveReadId: "bot" });
    store.patchGroupTask(room.id, room.threadId, { archivedAt: 20, archiveReadId: "room" });
    const next = restart();
    expect(next.taskByThread(bot.id, bot.threadId)?.archiveReadId).toBe("bot");
    expect(next.groupTaskByThread(room.id, room.threadId)?.archiveReadId).toBe("room");
    next.patchTask(bot.id, bot.threadId, { archivedAt: undefined });
    next.patchGroupTask(room.id, room.threadId, { archivedAt: null });
    const reopened = restart();
    expect(reopened.taskByThread(bot.id, bot.threadId)?.archiveReadId).toBeUndefined();
    expect(reopened.groupTaskByThread(room.id, room.threadId)?.archiveReadId).toBeUndefined();
  });

  it("loads from rows exactly what the unflipped folder held, through the flipped registry", () => {
    const { store, before } = flippedStore();
    expect(activeFlippedRegistry(), "the flipped registry is the Store's").not.toBeNull();
    expect(activeThreadRows()).toBeNull();
    expect(persisted(store)).toEqual(before);
    expect(threadRowsHealth()).toMatchObject({ mode: "flipped", layout: "rows" });
  });

  it("no switch turns the rows off on a flipped folder", () => {
    const was = process.env.OMB_THREAD_ROWS;
    process.env.OMB_THREAD_ROWS = "off";
    try {
      const { store, before } = flippedStore();
      expect(activeFlippedRegistry()).not.toBeNull();
      expect(persisted(store)).toEqual(before);
    } finally {
      if (was === undefined) delete process.env.OMB_THREAD_ROWS; else process.env.OMB_THREAD_ROWS = was;
    }
  });

  it("create, patch, delete, delete the active thread, messages, a new bot and a deleted bot all survive a restart", () => {
    const { store } = flippedStore();
    const [sol, ada] = store.bots as [typeof store.bots[number], typeof store.bots[number]];
    const threadIds = () => store.bot(ada.id)!.tasks!.map((task) => task.threadId);
    const made = store.createTask(ada.id, "Made after the flip", false)!;
    store.renameTask(ada.id, made.threadId, "Renamed after the flip");
    store.patchTask(ada.id, threadIds()[2]!, { pinned: true });
    store.appendMessage(made.threadId, { role: "bot", kind: "text", text: "hello" });
    store.deleteTasks(ada.id, [threadIds()[3]!]);
    const active = store.bot(ada.id)!.threadId;
    store.deleteTask(ada.id, active);
    expect(store.bot(ada.id)!.threadId, "another thread is the active one now").not.toBe(active);
    const room = store.groups[0]!;
    store.createGroupTask(room.id, "Room after the flip", true);
    const eve = store.createBot({ name: "Eve" }, { seedMessages: false });
    store.createTask(eve.id, "Eve's second", true);
    store.deleteBot(sol.id);
    flushLaterSaves();

    const memory = persisted(store);
    const again = restart();
    expect(activeFlippedRegistry()).not.toBeNull();
    expect(persisted(again)).toEqual(memory);
    expect(again.bots.map((bot) => bot.name).sort()).toEqual(["Ada", "Eve"]);
    expect(again.bot(ada.id)!.tasks!.map((task) => task.title)).toContain("Renamed after the flip");
    const deleted = rowsOf(DATA_DIR).filter((row) => row.deleted).map((row) => row.id);
    expect(deleted, "the two deleted threads keep their rows, marked").toHaveLength(2);
    expect(deleted).toContain(active);
    expect(rowsOf(DATA_DIR).some((row) => row.owner === sol.id), "a deleted bot's rows go with it").toBe(false);
    expect(activeFlippedRegistry()!.health()).toMatchObject({ jsonWriteFailures: 0, unacceptedFiles: 0, orphanOwners: 0, generationWriteFailures: 0 });
    expect(JSON.parse(botsFile()).every((record: { tasks?: unknown; threadsIn?: unknown }) => record.tasks === undefined && record.threadsIn !== undefined)).toBe(true);

    // And once more: a restart with nothing in between changes nothing.
    expect(persisted(restart())).toEqual(memory);
  });

  it("a title, a message, a pin, a turn's cursor, a new thread that is not shown and a deleted one: bots.json is never rewritten", () => {
    const { store } = flippedStore();
    const ada = store.bots.find((bot) => bot.name === "Ada")!;
    const ids = ada.tasks!.map((task) => task.threadId);
    store.renameTask(ada.id, ids[1]!, "Settle"); // the first save after a start writes what the start's repairs changed
    flushLaterSaves();
    const before = botsFile();
    const steps: [string, () => void][] = [
      ["a title", () => store.renameTask(ada.id, ids[1]!, "One")],
      ["a title again", () => store.renameTask(ada.id, ids[1]!, "Two")],
      ["the active thread's title", () => store.renameTask(ada.id, ada.threadId, "Active renamed")],
      ["a message", () => { store.appendMessage(ids[2]!, { role: "bot", kind: "text", text: "hello" }); store.renameTask(ada.id, ids[2]!, "After a message"); }],
      ["a pin", () => store.patchTask(ada.id, ids[2]!, { pinned: true })],
      ["the active thread's engine cursor", () => store.setResumeCursor(ada.id, "claude", { session: "s1" })],
      ["usage", () => store.addTaskUsage(ada.id, ada.threadId, { inputTokens: 10, outputTokens: 5 } as never)],
      ["a thread made without showing it", () => store.createTask(ada.id, "Quiet", false)],
      ["a deleted thread that was not the active one", () => store.deleteTasks(ada.id, [ids[3]!])],
    ];
    for (const [name, run] of steps) {
      run();
      flushLaterSaves();
      expect(botsFile() === before, name).toBe(true);
    }
    store.createTask(ada.id, "Shown", true);
    expect(botsFile() === before, "the active thread changed: that is the bot's own record").toBe(false);
    const memory = persisted(store);
    expect(persisted(restart())).toEqual(memory);
  });

  it("paged lists and the fetch by id treat a kept, deleted row as deleted, also after a restart", async () => {
    const { store } = flippedStore();
    const ada = store.bots.find((bot) => bot.name === "Ada")!;
    const [kept, gone] = [ada.tasks![1]!.threadId, ada.tasks![2]!.threadId];
    store.deleteTasks(ada.id, [gone]);
    const fresh = restart();
    expect(rowsOf(DATA_DIR).find((row) => row.id === gone)?.deleted, "the row is kept, marked").toBe(true);
    const flipped = activeFlippedRegistry()!;
    expect(typeof flipped.deletedThreadAt({ kind: "bot", id: ada.id }, gone)).toBe("number");
    expect(flipped.deletedThreadAt({ kind: "bot", id: ada.id }, kept), "a live conversation").toBeUndefined();
    expect(flipped.deletedThreadAt({ kind: "bot", id: "another-bot" }, gone), "asked of another bot").toBeUndefined();
    expect(flipped.deletedThreadAt({ kind: "bot", id: ada.id }, "never-was")).toBeUndefined();

    // The paged list is made from what loaded: the deleted conversation is on no page, in any state.
    const wire = (bot: (typeof fresh.bots)[number]) => ({ ...bot, tasks: bot.tasks ?? [] }) as never;
    const loaded = fresh.bot(ada.id)!;
    for (const state of ["open", "settled", "archived"] as const) {
      const page = listPagedThreads((loaded.tasks ?? []) as never, { state, before: null, limit: 500, query: null, now: Date.now() });
      expect(JSON.stringify(page), state).not.toContain(gone);
    }
    // The fetch by id, through the host's routes of a server run that never saw the delete.
    const everything = { everything: true, bot: () => true, thread: () => true, hides: () => false, ownTask: <T,>(wired: T) => wired } as never;
    const hidden = { ...(everything as object), everything: false, hides: (threadId: string) => threadId === gone } as never;
    const host = (viewer: unknown) => createThreadPagesHost({ store: fresh, broadcast: () => {}, wireBot: wire, visibleFor: () => viewer as never, unlisted: () => false, claimed: () => false, awaitingAnswer: () => [], armedThreads: () => [] });
    const get = async (viewer: unknown, threadId: string) => {
      let status = 0, body: any;
      const url = new URL(`http://127.0.0.1/api/bots/${ada.id}/threads/${threadId}`);
      await host(viewer).routes({ req: {} as IncomingMessage, res: {} as ServerResponse, url, path: url.pathname, method: "GET", auth: { kind: "loopback", scopes: ["admin", "client"] } as never,
        json: (_res: unknown, code: number, sent: unknown) => { status = code; body = sent; }, readBody: async () => ({}) } as never);
      return { status, body };
    };
    expect(await get(everything, gone)).toMatchObject({ status: 410, body: { status: "deleted", threadId: gone } });
    expect((await get(everything, kept)).status).toBe(200);
    expect((await get(everything, "never-was")).status, "unknown is not deleted").toBe(404);
    expect((await get(hidden, gone)).status, "not said to a viewer who could not have read it").toBe(404);
  });
});
