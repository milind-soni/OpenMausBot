// The stage (b) review's adversarial cases (R1, R3-R5, R7, R8), kept as tests with the fixed behaviour asserted.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { foldIdentity, ownerText, scanFileTexts, textsOfFile, type Sliced } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows, applyThreadRowsSwitch, closeThreadRows, type DualRegistry } from "./registry-dual.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import { rowFaults, SLICE_MS } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION, seededRandom } from "./testing/registry-diff.ts";
import { threadRowsFlagStore } from "./thread-rows/flag.ts";

const DB = () => join(DATA_DIR, REGISTRY_DB);
const env = { ...process.env };
afterAll(() => { process.env = env; });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const runSliced = <T,>(work: Sliced<T>): T => { for (;;) { const step = work.next(); if (step.done) return step.value; } };

/** What the rows and the files disagree on (empty when they agree). */
function diffRowsFiles(): string[] {
  const db = new DatabaseSync(DB(), { readOnly: true });
  try {
    const rows = (db.prepare("SELECT owner_kind, owner_id, thread_id, record FROM threads ORDER BY owner_kind, owner_id, seq").all() as { owner_kind: string; owner_id: string; thread_id: string; record: string }[]).map((row) => `${row.owner_kind}:${row.owner_id} ${row.thread_id} ${row.record}`);
    const files: string[] = [];
    for (const [file, kind, persistence] of [["bots.json", "bot", BOT_PERSISTENCE], ["groups.json", "group", ROOM_PERSISTENCE]] as const) {
      for (const owner of textsOfFile(readFileSync(join(DATA_DIR, file), "utf8"), persistence as never)) owner.ids?.forEach((id, i) => { if (id) files.push(`${kind}:${owner.id} ${id} ${owner.tasks![i]}`); });
    }
    const a = new Set(rows), b = new Set(files);
    return [...rows.filter((x) => !b.has(x)).map((x) => `rows-only ${x.slice(0, 120)}`), ...files.filter((x) => !a.has(x)).map((x) => `file-only ${x.slice(0, 120)}`)];
  } finally { db.close(); }
}

function bigBot(store: Store, n: number) {
  const bot = store.createBot({ name: "Big" }, { seedMessages: false });
  flushLaterSaves();
  const template = store.tasks(bot.id)[0]!;
  store.patchBot(bot.id, { tasks: Array.from({ length: n }, (_, i) => ({ ...structuredClone(template), threadId: `th-${i}`, title: `Thread ${i} ${"lorem ipsum dolor sit amet ".repeat(30)}` })) } as never);
  store.createGroup("Room0", [bot.id]);
  flushLaterSaves();
  return bot;
}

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
      expect(performance.now() - at, "the save and its row commit never wait seconds (loose, for busy CI machines)").toBeLessThan(1500);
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
      try {
        expect(db.prepare("SELECT owner_id FROM threads WHERE thread_id = ?").all(shared.threadId).map((row) => (row as { owner_id: string }).owner_id)).toEqual([b.id]);
      } finally { db.close(); }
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
      expect(performance.now() - at, "a save and its row commit beside a reader never wait seconds").toBeLessThan(1500);
      at = performance.now();
      closeThreadRows();
      expect(performance.now() - at, "the close's checkpoint does not wait for the reader (it used to wait 5 s)").toBeLessThan(1500);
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

  it("R9: a save that lands while a sliced repair serializes the owner is in the rows afterwards, never behind the file under a matching identity", async () => {
    process.env.OMB_THREAD_ROWS_CHECK = "";
    const { store, rows } = open();
    const bot = bigBot(store, 11168);
    rows.startNow();
    expect(diffRowsFiles()).toEqual([]);
    // A row the verifier will find different (written by a second connection, as SQLite allows on every platform).
    { const w = new DatabaseSync(DB()); w.exec(`UPDATE threads SET record = '{"x":1}' WHERE thread_id = 'th-7'`); w.close(); }
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      rows.verifier.start();
      let turns = 0;
      while (!rows.rows.busy && turns++ < 2000) await tick();
      await tick(); // one slice into the repair
      expect(rows.rows.busy, "the repair is still running when the save lands").toBe(true);
      store.renameTask(bot.id, "th-20", "renamed during the repair");
      turns = 0;
      while ((rows.rows.busy || rows.health().state !== "ready") && turns++ < 5000) await tick();
      for (let i = 0; i < 5; i++) await tick();
      rows.flushRows();
      const db = new DatabaseSync(DB(), { readOnly: true });
      const row = (db.prepare("SELECT record FROM threads WHERE thread_id = 'th-20'").get() as { record: string }).record;
      db.close();
      expect(row).toContain("renamed during the repair");
      expect(diffRowsFiles().filter((line) => !line.includes(" th-7 "))).toEqual([]);
    } finally { log.mockRestore(); }
  }, 60_000);

  it("R10: saves (rename, create, delete, a room) between the slices of a first backfill, and a close in the middle: the rows end equal to the files", async () => {
    process.env.OMB_THREAD_ROWS_CHECK = "";
    const { store, rows } = open();
    const bot = bigBot(store, 1200);
    const room = store.createGroup("Room", [bot.id]);
    store.createGroupTask(room.id, "R0", false);
    flushLaterSaves();
    // Each slice finds its time over after one step (a hundred rows), on any machine: that makes about thirty of them.
    let clock = 0;
    const time = vi.spyOn(performance, "now").mockImplementation(() => (clock += SLICE_MS - 1));
    let i = 0, closed = false;
    try {
      rows.start();
      for (let turn = 0; turn < 5000 && (rows.health().state !== "ready" || rows.rows.busy); turn++) {
        await tick();
        i++;
        store.renameTask(bot.id, `th-${i * 7}`, `renamed ${i}`);
        if (i % 4 === 0) store.createTask(bot.id, `new ${i}`, false);
        if (i % 5 === 0) store.deleteTask(bot.id, `th-${600 + i}`);
        if (i % 6 === 0) store.createGroupTask(room.id, `room ${i}`, false);
        flushLaterSaves();
        // The first rows are committed, the next are written and not yet committed, most are still to come.
        if (!closed && i === 10) {
          expect(rows.health()).toMatchObject({ state: "rebuilding", commits: 1 });
          closed = true; closeThreadRows(); store.renameTask(bot.id, "th-1", "after close");
        }
      }
    } finally { time.mockRestore(); }
    for (let k = 0; k < 10; k++) await tick();
    rows.rows.finishWork(); rows.flushRows();
    expect(closed).toBe(true);
    expect(rows.health().state).toBe("ready");
    expect(diffRowsFiles()).toEqual([]);
  }, 60_000);

  it("R12: the sliced scan gives what parsing gives for files JSON.stringify wrote, tricky strings included", () => {
    const rnd = seededRandom(7);
    const nasty = ["\"", "\\", "[", "]", "{", "}", ",", ":", "\"tasks\":[", "\\\"", "\u0000", " ", "é", "😀", "\ud800", "tasks", "\"id\":\"x\""];
    const str = () => Array.from({ length: rnd.int(6) }, () => rnd.chance(0.5) ? nasty[rnd.int(nasty.length)] : String.fromCharCode(32 + rnd.int(90))).join("");
    for (let trial = 0; trial < 300; trial++) {
      const owners = Array.from({ length: rnd.int(4) }, (_, o) => {
        const rec: Record<string, unknown> = { id: `o${o}${str()}`, name: str(), meta: { tasks: [str()], nested: [[str()]] } };
        if (rnd.chance(0.8)) rec.tasks = Array.from({ length: rnd.int(5) }, (_, t) => rnd.chance(0.1) ? null : { threadId: `t${t}${str()}`, title: str(), tasks: [{ threadId: "inner" }], n: rnd.next() * 1e21 });
        rec.after = { k: str() };
        return rec;
      });
      const text = JSON.stringify(owners);
      const scanned = runSliced(scanFileTexts(text));
      const parsed = textsOfFile(text, { record: (o: Record<string, unknown>, tasks: unknown) => ({ ...o, tasks: o.tasks == null ? undefined : tasks }), task: (t: unknown) => t } as never);
      expect(scanned.map(ownerText), text).toEqual(parsed.map(ownerText));
      expect(scanned.map((o) => o.ids), text).toEqual(parsed.map((o) => o.ids));
      expect(scanned.map((o) => o.id), text).toEqual(parsed.map((o) => o.id));
      expect(foldIdentity(scanned), text).toBe(foldIdentity(parsed));
    }
  });
});
