import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { textsOfFile } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows, type DualRegistry } from "./registry-dual.ts";
import { readRegistryHistory } from "./registry-history.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import { rowFaults } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";

const DB = () => join(DATA_DIR, REGISTRY_DB);
const env = { ...process.env };
afterAll(() => { process.env = env; });

function fresh(): void {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
}

function open(): { store: Store; rows: DualRegistry } {
  const store = new Store(REGISTRY_SELECTION);
  const rows = activeThreadRows();
  if (!rows) throw new Error("rows are off");
  return { store, rows };
}

/** Every row, by owner, in seq order: [owner, threadId, record]. */
function rowsOnDisk(): [string, string, string][] {
  activeThreadRows()?.flushRows(); // what this turn's saves owe the rows, committed as the next turn would
  const db = new DatabaseSync(DB(), { readOnly: true });
  try {
    return (db.prepare("SELECT owner_kind, owner_id, thread_id, record FROM threads ORDER BY owner_kind, owner_id, seq").all() as { owner_kind: string; owner_id: string; thread_id: string; record: string }[])
      .map((row) => [`${row.owner_kind}:${row.owner_id}`, row.thread_id, row.record]);
  } finally {
    db.close();
  }
}

/** The same, from bots.json and groups.json as they are on disk. */
function rowsOfFiles(): [string, string, string][] {
  const out: [string, string, string][] = [];
  for (const [file, kind, persistence] of [["bots.json", "bot", BOT_PERSISTENCE], ["groups.json", "group", ROOM_PERSISTENCE]] as const) {
    for (const owner of textsOfFile(readFileSync(join(DATA_DIR, file), "utf8"), persistence as never)) owner.ids?.forEach((id, i) => { if (id) out.push([`${kind}:${owner.id}`, id, owner.tasks![i]!]); });
  }
  return out.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
}

const sortedByOwner = (rows: [string, string, string][]) => [...rows].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

function seed(store: Store) {
  const bot = store.createBot({ name: "Ada" }, { seedMessages: false });
  for (let i = 0; i < 5; i++) store.createTask(bot.id, `T${i}`, i === 2);
  const room = store.createGroup("Room", [bot.id]);
  store.createGroupTask(room.id, "R0", false);
  flushLaterSaves();
  return { bot, room };
}

describe("thread rows beside bots.json and groups.json (stage b)", () => {
  beforeEach(() => {
    fresh();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "1";
    rowFaults.failNext = null;
    rowFaults.beforeCommit = null;
  });

  it("never opens registry.db before start, nor when the switch says off", () => {
    const { store, rows } = open();
    seed(store);
    expect(existsSync(DB())).toBe(false);
    expect(rows.health()).toMatchObject({ state: "waiting" });
    fresh();
    process.env.OMB_THREAD_ROWS = "off";
    const off = new Store(REGISTRY_SELECTION);
    seed(off);
    expect(activeThreadRows()).toBeNull();
    expect(existsSync(DB())).toBe(false);
  });

  it("backfills every thread at start, then writes each save's changed threads from the file's own strings", () => {
    const { store, rows } = open();
    const { bot, room } = seed(store);
    rows.startNow();
    expect(rows.health()).toMatchObject({ state: "ready", backfill: { state: "done", rows: 6 + 1 + 1 } });
    expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
    const [first, second] = store.tasks(bot.id);
    store.renameTask(bot.id, first!.threadId, "Renamed");
    store.createTask(bot.id, "Appended?", false);
    store.deleteTask(bot.id, second!.threadId);
    store.patchGroupTask(room.id, store.groupTasks(room.id)[0]!.threadId, { title: "Room renamed" });
    store.addTaskUsage(bot.id, first!.threadId, { input: 1, output: 2, costUsd: null });
    flushLaterSaves();
    expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
    // Order: rows in seq order are the file's list order.
    expect(rowsOnDisk().filter(([owner]) => owner === `bot:${bot.id}`).map(([, id]) => id)).toEqual(store.tasks(bot.id).map((task) => task.threadId));
  });

  it("trusts the rows at the next start when the identity matches, and rebuilds them when the JSON changed behind them", () => {
    let { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const commits = rows.health().commits!;
    ({ store, rows } = open());
    rows.startNow();
    expect(rows.health(), "a matching identity writes nothing").toMatchObject({ state: "ready", commits: 1 });
    expect(commits).toBeGreaterThan(0);
    // A rollback release (or a hand edit) changes bots.json while the rows sleep.
    const bots = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    bots[0].tasks[0].title = "Edited by someone else";
    bots[0].tasks.splice(1, 1);
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(bots));
    ({ store, rows } = open());
    rows.startNow();
    expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
    expect(store.tasks(bot.id)[0]!.title).toBe("Edited by someone else");
  });

  it("a row write that fails never throws to the save, keeps what it owes and catches up at the next save", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const step of ["begin", "write", "commit"] as const) {
        rowFaults.failNext = step;
        const before = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
        expect(() => store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, `Failed rows at ${step}`)).not.toThrow();
        expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8"), "the JSON holds the change").not.toBe(before);
        expect(() => rows.flushRows()).not.toThrow();
        expect(rows.health()).toMatchObject({ stale: true });
        store.renameTask(bot.id, store.tasks(bot.id)[3]!.threadId, `Next save after ${step}`);
        rows.flushRows();
        expect(rows.health()).toMatchObject({ stale: false });
        expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
      }
      expect(rows.health().writeFailures).toBe(3);
    } finally {
      log.mockRestore();
    }
  });

  it("makes registry.db again when it is damaged at start, deleted mid-run, or corrupted mid-run", () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let { store, rows } = open();
      const { bot } = seed(store);
      rows.startNow();
      rows.close();
      writeFileSync(DB(), "this is not a database at all, but it is long enough to look like one".repeat(100));
      rmSync(`${DB()}-wal`, { force: true });
      rmSync(`${DB()}-shm`, { force: true });
      ({ store, rows } = open());
      rows.startNow();
      expect(rows.health()).toMatchObject({ state: "ready" });
      expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
      // Deleted under the server (not on Windows, which refuses to delete an open file): the next flush, after the
      // recheck interval, notices and builds it again.
      if (process.platform !== "win32") {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
        try {
          rmSync(DB(), { force: true }); rmSync(`${DB()}-wal`, { force: true }); rmSync(`${DB()}-shm`, { force: true });
          vi.setSystemTime(Date.now() + 5_000);
          store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, "After the delete");
          rows.flushRows();
        } finally {
          vi.useRealTimers();
        }
        expect(rows.health().state).toBe("waiting");
        rows.rows.start(); rows.rows.finishWork(); // what the scheduled turns do
        expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
      }
    } finally {
      log.mockRestore();
    }
  });

  it("leaves a registry.db from a later release alone and runs with rows off", () => {
    let { store, rows } = open();
    seed(store);
    rows.startNow();
    rows.close();
    const db = new DatabaseSync(DB());
    db.exec("PRAGMA user_version = 7");
    db.close();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      ({ store, rows } = open());
      rows.startNow();
      expect(rows.health()).toMatchObject({ state: "off" });
      const check = new DatabaseSync(DB(), { readOnly: true });
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
      check.close();
    } finally {
      log.mockRestore();
    }
  });

  it("the verifier counts a thread changed in place with no save, rewrites its rows from memory and asks for a whole pass", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const clean = rows.verifier.runPass();
    expect(clean).toMatchObject({ passes: 1, mismatches: 0, missing: 0, extra: 0 });
    expect(clean.rowsCompared).toBe(8);
    const task = store.tasks(bot.id)[1]! as { title?: string };
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      task.title = "changed in place, never saved";
      const counts = rows.verifier.runPass();
      expect(counts).toMatchObject({ passes: 2, mismatches: 1, repaired: 1, cleanStreak: 0 });
      expect(rowsOnDisk().find(([, id]) => id === store.tasks(bot.id)[1]!.threadId)![2]).toContain("changed in place, never saved");
      flushLaterSaves(); // the whole pass the repair asked for
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toContain("changed in place, never saved");
      expect(rows.verifier.runPass()).toMatchObject({ passes: 3, mismatches: 1, cleanStreak: 1 });
      expect(readRegistryHistory(DATA_DIR).flipBlocked).toBe(true);
      expect(readRegistryHistory(DATA_DIR).flipBlockedReason).toBe("verifier");
    } finally {
      log.mockRestore();
    }
  });

  it("the verifier skips its pass while a roster file is unreadable, instead of deleting the missing owners' rows", () => {
    let { store, rows } = open();
    seed(store);
    rows.startNow();
    const before = rowsOnDisk();
    expect(before.length).toBeGreaterThan(0);
    writeFileSync(join(DATA_DIR, "bots.json"), "{}");
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      ({ store, rows } = open());
      expect(store.bots).toEqual([]);
      rows.startNow();
      expect(rows.verifier.runPass()).toMatchObject({ passes: 0, extra: 0, repaired: 0 });
      expect(rowsOnDisk()).toEqual(before);
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toBe("{}");
    } finally {
      rows.verifier.stop();
      log.mockRestore();
    }
  });
});

describe("the verifier and the flush never throw out of their own turn", () => {
  beforeEach(() => {
    fresh();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "";
  });

  it("a verifier slice that throws ends its pass, counted, instead of an uncaught exception", async () => {
    const { store, rows } = open();
    seed(store);
    rows.startNow();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const persistence = (rows.verifier as unknown as { sources: { persistence: (file: string) => unknown } }).sources;
    const real = persistence.persistence;
    persistence.persistence = () => ({ task: () => { throw new Error("a bug in a serializer"); }, record: () => ({}) });
    try {
      rows.verifier.start();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(rows.verifier.counts.errors).toBe(1);
    } finally {
      persistence.persistence = real;
      rows.verifier.stop();
      log.mockRestore();
    }
  });

  it("anything outside the commit that throws during a flush is counted and leaves the rows owed, never thrown to the save", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const plan = vi.spyOn(rows.rows, "flush").mockImplementationOnce(() => { throw new Error("a bug in the planner"); });
    try {
      expect(() => store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, "Still saved")).not.toThrow();
      expect(() => rows.flushRows()).not.toThrow();
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toContain("Still saved");
      expect(rows.health()).toMatchObject({ stale: true, writeFailures: 1 });
      plan.mockRestore();
      store.renameTask(bot.id, store.tasks(bot.id)[1]!.threadId, "Caught up");
      rows.flushRows();
      expect(rows.health()).toMatchObject({ stale: false });
      expect(sortedByOwner(rowsOnDisk())).toEqual(rowsOfFiles());
    } finally {
      log.mockRestore();
    }
  });

  it("a thread id in two bots is counted as a duplicate, never repaired back and forth", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    const other = store.createBot({ name: "Bea" }, { seedMessages: false });
    // A copy of one of Ada's threads under Bea, as a whole-list replacement could leave it.
    store.patchBot(other.id, { tasks: [...store.tasks(other.id), { ...structuredClone(store.tasks(bot.id)[1]!) }] } as never);
    flushLaterSaves();
    rows.startNow();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let pass = 0; pass < 3; pass++) rows.verifier.runPass();
      expect(rows.verifier.counts).toMatchObject({ duplicates: 1, missing: 0, repaired: 0 });
    } finally {
      log.mockRestore();
    }
  });
});
