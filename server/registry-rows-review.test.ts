// The stage (b) review's adversarial cases (R1, R3-R5, R7, R8), kept as tests with the fixed behaviour asserted.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { textsOfFile } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows, applyThreadRowsSwitch, closeThreadRows, type DualRegistry } from "./registry-dual.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import { rowFaults } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";
import { threadRowsFlagStore } from "./thread-rows/flag.ts";

const DB = () => join(DATA_DIR, REGISTRY_DB);
const env = { ...process.env };
afterAll(() => { process.env = env; });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function fresh(): void {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
}
function open(): { store: Store; rows: DualRegistry } {
  const store = new Store(REGISTRY_SELECTION);
  return { store, rows: activeThreadRows()! };
}
function seed(store: Store) {
  const bot = store.createBot({ name: "Ada" }, { seedMessages: false });
  for (let i = 0; i < 5; i++) store.createTask(bot.id, `T${i}`, i === 2);
  const room = store.createGroup("Room", [bot.id]);
  store.createGroupTask(room.id, "R0", false);
  flushLaterSaves();
  return { bot, room };
}
function rowsMatchFiles(): void {
  activeThreadRows()?.flushRows();
  const db = new DatabaseSync(DB(), { readOnly: true });
  try {
    const rows = (db.prepare("SELECT owner_kind, owner_id, thread_id, record FROM threads ORDER BY owner_kind, owner_id, seq").all() as { owner_kind: string; owner_id: string; thread_id: string; record: string }[]).map((row) => `${row.owner_kind}:${row.owner_id} ${row.thread_id} ${row.record}`);
    const files: string[] = [];
    for (const [file, kind, persistence] of [["bots.json", "bot", BOT_PERSISTENCE], ["groups.json", "group", ROOM_PERSISTENCE]] as const) {
      for (const owner of textsOfFile(readFileSync(join(DATA_DIR, file), "utf8"), persistence as never)) owner.ids?.forEach((id, i) => { if (id) files.push(`${kind}:${owner.id} ${id} ${owner.tasks![i]}`); });
    }
    expect([...rows].sort()).toEqual([...files].sort());
  } finally { db.close(); }
}

describe("thread rows: the cases the stage (b) review found", () => {
  beforeEach(() => {
    fresh();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "1";
    rowFaults.failNext = null;
    rowFaults.beforeCommit = null;
  });

  it("R1: another connection holding the write lock: the save never waits on it, its row commit gives up within about 100 ms, and nothing throws", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const other = new DatabaseSync(DB());
    other.exec("BEGIN IMMEDIATE");
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const at = performance.now();
      expect(() => { store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, "While locked"); rows.flushRows(); }).not.toThrow();
      expect(performance.now() - at, "the save and its row commit").toBeLessThan(400);
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toContain("While locked");
      expect(rows.health()).toMatchObject({ stale: true });
    } finally {
      other.exec("ROLLBACK"); other.close();
      log.mockRestore();
    }
    store.renameTask(bot.id, store.tasks(bot.id)[1]!.threadId, "After unlock");
    rowsMatchFiles();
  });

  it("R3: a close (the maintenance flush) wins over a start a save already scheduled", async () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    closeThreadRows();
    store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, "During maintenance");
    rows.flushRows(); // schedules a start in a later turn
    closeThreadRows(); // and the maintenance closes again before that turn
    for (let i = 0; i < 5; i++) await tick();
    expect(rows.health().state).toBe("closed");
    store.renameTask(bot.id, store.tasks(bot.id)[1]!.threadId, "After maintenance");
    rows.flushRows();
    for (let i = 0; i < 50 && rows.health().state !== "ready"; i++) await tick();
    rows.rows.finishWork();
    expect(rows.health().state).toBe("ready");
    rowsMatchFiles();
  });

  it("R4: a thread id held by two bots does not flap, and when one drops it the row follows the other", () => {
    process.env.OMB_THREAD_ROWS_CHECK = "";
    const { store, rows } = open();
    const a = store.createBot({ name: "A" }, { seedMessages: false }), b = store.createBot({ name: "B" }, { seedMessages: false });
    store.createTask(a.id, "Shared", false);
    flushLaterSaves();
    rows.startNow();
    const shared = store.tasks(a.id).find((task) => task.title === "Shared")!;
    store.patchBot(b.id, { tasks: [...store.tasks(b.id), structuredClone(shared)] } as never);
    flushLaterSaves();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let pass = 0; pass < 3; pass++) expect(rows.verifier.runPass()).toMatchObject({ mismatches: 0, missing: 0, repaired: 0, duplicates: 1 });
      store.patchBot(a.id, { tasks: store.tasks(a.id).filter((task) => task.threadId !== shared.threadId) } as never);
      flushLaterSaves();
      rows.flushRows();
      const db = new DatabaseSync(DB(), { readOnly: true });
      expect(db.prepare("SELECT owner_id FROM threads WHERE thread_id = ?").all(shared.threadId).map((row) => (row as { owner_id: string }).owner_id)).toEqual([b.id]);
      db.close();
    } finally { log.mockRestore(); }
  });

  it("R5: a registry.db with a foreign schema: rows fail, saves go on, and a lasting failure is logged once, not at every retry", () => {
    const db = new DatabaseSync(DB());
    db.exec("CREATE TABLE threads (x TEXT)");
    db.close();
    const lines: string[] = [];
    const log = vi.spyOn(console, "warn").mockImplementation((line: string) => { lines.push(String(line)); });
    try {
      const { store, rows } = open();
      const { bot } = seed(store);
      rows.startNow();
      for (let retry = 0; retry < 3; retry++) { rows.rows.start(); rows.rows.finishWork(); } // what the retries do
      expect(() => store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, "y")).not.toThrow();
      expect(rows.health()).toMatchObject({ state: "failed" });
      expect(lines.filter((line) => line.startsWith("thread rows:")).length).toBe(1);
    } finally { log.mockRestore(); }
  });

  it("R7: a drift on one thread is repaired in the first pass even while another thread of the owner is named", () => {
    process.env.OMB_THREAD_ROWS_CHECK = "";
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    const [a, b] = store.tasks(bot.id);
    (a as { title: string }).title = "drift, unnamed";
    store.threadChangedInPlace(bot.id, b!.threadId); // a message landed on b
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(rows.verifier.runPass()).toMatchObject({ mismatches: 1, repaired: 1 });
      flushLaterSaves(); // the whole pass the repair asked for
      rows.flushRows();
      expect(rows.verifier.runPass()).toMatchObject({ mismatches: 1, repaired: 1, cleanStreak: 1 });
    } finally { log.mockRestore(); }
  });

  it("R8: a reader holding a read transaction (as the Cloud stage's snapshot does) never holds up a save or the close", () => {
    const { store, rows } = open();
    const { bot } = seed(store);
    rows.startNow();
    for (let i = 0; i < 20; i++) { store.renameTask(bot.id, store.tasks(bot.id)[0]!.threadId, `grow the log ${i}`); rows.flushRows(); }
    const reader = new DatabaseSync(DB(), { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM threads").get();
    try {
      let at = performance.now();
      store.renameTask(bot.id, store.tasks(bot.id)[1]!.threadId, "with a reader");
      rows.flushRows();
      expect(performance.now() - at, "a save and its row commit beside a reader").toBeLessThan(400);
      at = performance.now();
      closeThreadRows();
      expect(performance.now() - at, "the close's checkpoint does not wait for the reader").toBeLessThan(400);
    } finally {
      reader.exec("COMMIT"); reader.close();
    }
  });

  it("a refreshed remote flag that turns rows off for this version stops them at once, without a restart", () => {
    delete process.env.OMB_THREAD_ROWS; // the environment would take precedence
    const { store, rows } = open();
    seed(store);
    rows.startNow();
    const off = vi.spyOn(threadRowsFlagStore(), "rowsOff").mockReturnValue(true);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      applyThreadRowsSwitch();
      expect(activeThreadRows()).toBeNull();
      expect(rows.health()).toMatchObject({ state: "off" });
      expect(() => { store.createTask(store.bots[0]!.id, "After the switch", false); rows.flushRows(); }).not.toThrow();
    } finally { off.mockRestore(); log.mockRestore(); }
  });
});
