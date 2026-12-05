// Stage (b)'s thread rows under real failures (docs/design/threads-in-sqlite.md, section 11): a crash between the JSON
// rename and the row commit, and inside the backfill; another process holding the database's write lock; a full
// database; a database damaged mid-run; and paths like Windows users' (spaces, non-ASCII) for the database and its
// sidecars. In every case the JSON is untouched by the rows and no save throws for them.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { foldIdentity, serializeOwner, textsOfFile } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows, type DualRegistry } from "./registry-dual.ts";
import { REGISTRY_DB, REGISTRY_DB_FILES, removeRegistryDb } from "./registry-db.ts";
import { RowRegistry, rowFaults } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";

const env = { ...process.env };
afterAll(() => { process.env = env; });
const CHILD = fileURLToPath(new URL("./testing/rows-crash-child.ts", import.meta.url));
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Turns of the event loop until the rows are ready again (the reset, the start and its slices each take turns). */
async function untilReady(rows: DualRegistry): Promise<void> {
  for (let i = 0; i < 500 && rows.health().state !== "ready"; i++) await tick();
  rows.rows.finishWork();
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
function seeded(): { store: Store; rows: DualRegistry; botId: string } {
  const { store, rows } = open();
  const bot = store.createBot({ name: "Ada" }, { seedMessages: false });
  for (let i = 0; i < 4; i++) store.createTask(bot.id, `T${i}`, false);
  const room = store.createGroup("Room", [bot.id]);
  store.createGroupTask(room.id, "R0", false);
  flushLaterSaves();
  return { store, rows, botId: bot.id };
}
const fileOf = (name: string) => readFileSync(join(DATA_DIR, name), "utf8");
/** The rows equal the files on disk: every owner's threads, in order, with the files' exact texts. */
function rowsMatchFiles(): void {
  activeThreadRows()?.flushRows();
  const db = new DatabaseSync(join(DATA_DIR, REGISTRY_DB), { readOnly: true });
  try {
    for (const [file, kind, persistence] of [["bots.json", "bot", BOT_PERSISTENCE], ["groups.json", "group", ROOM_PERSISTENCE]] as const) {
      for (const owner of textsOfFile(fileOf(file), persistence as never)) {
        const rows = db.prepare("SELECT thread_id, record FROM threads WHERE owner_kind = ? AND owner_id = ? ORDER BY seq").all(kind, owner.id) as { thread_id: string; record: string }[];
        expect(rows.map((row) => [row.thread_id, row.record])).toEqual((owner.ids ?? []).map((id, i) => [id, owner.tasks![i]]));
      }
    }
  } finally { db.close(); }
}
function storedIdentity(): string | undefined {
  const db = new DatabaseSync(join(DATA_DIR, REGISTRY_DB), { readOnly: true });
  try { return (db.prepare("SELECT value FROM registry_meta WHERE key = 'identity.bots'").get() as { value: string } | undefined)?.value; } finally { db.close(); }
}
const fileIdentity = () => foldIdentity(textsOfFile(fileOf("bots.json"), BOT_PERSISTENCE as never));
/** A child that killed itself (SIGKILL): POSIX reports the signal; Windows has no signals and reports a failed exit with
 * no signal, so there the child is known killed by not having reached its last line. */
function wasKilled(result: ReturnType<typeof spawnSync>): boolean {
  if (process.platform !== "win32") return result.signal === "SIGKILL";
  return result.status !== 0 && !String(result.stdout).includes("not killed");
}
function child(mode: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, mode], { env: { ...process.env, OMB_DATA_DIR: DATA_DIR, OMB_THREAD_ROWS: "shadow", OMB_THREAD_ROWS_CHECK: "", OMB_DISABLE_ANNOUNCEMENTS: "1" }, encoding: "utf8", timeout: 60_000 });
}

describe("thread rows under real failures", () => {
  beforeEach(() => {
    fresh();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "1";
    rowFaults.failNext = null;
    rowFaults.errcode = 13;
    rowFaults.beforeCommit = null;
  });

  it("a crash between the JSON rename and the row commit: the restart finds the identity changed and rebuilds the rows from the JSON", () => {
    const { rows } = seeded();
    rows.startNow();
    rows.retire();
    closeMessageDb();
    const killed = child("save");
    expect(wasKilled(killed), String(killed.stderr)).toBe(true);
    expect(fileOf("bots.json"), "the JSON was renamed before the crash").toContain("Renamed just before the crash");
    expect(storedIdentity(), "the rows' identity is the file's before the save").not.toBe(fileIdentity());
    const again = open();
    again.rows.startNow();
    expect(again.rows.health()).toMatchObject({ state: "ready", backfill: { state: "done" } });
    expect(storedIdentity()).toBe(fileIdentity());
    rowsMatchFiles();
  }, 60_000);

  it("a crash between several JSON renames of one turn and their one coalesced row commit: the restart rebuilds with all of them", () => {
    const { rows } = seeded();
    rows.startNow();
    rows.retire();
    closeMessageDb();
    const killed = child("saves");
    expect(wasKilled(killed), String(killed.stderr)).toBe(true);
    expect(killed.stdout, "the saves of one turn made one commit, the one killed").toContain("commits before the turn's flush: 0");
    for (const text of ["Renamed just before the crash", "Created in the same turn", "Renamed again in the same turn"]) expect(fileOf("bots.json")).toContain(text);
    expect(storedIdentity()).not.toBe(fileIdentity());
    const again = open();
    again.rows.startNow();
    expect(storedIdentity()).toBe(fileIdentity());
    rowsMatchFiles();
  }, 60_000);

  it("a crash inside the first backfill leaves no marker, and the next start backfills again", () => {
    seeded();
    activeThreadRows()!.retire();
    closeMessageDb();
    const killed = child("backfill");
    expect(wasKilled(killed), String(killed.stderr)).toBe(true);
    const db = new DatabaseSync(join(DATA_DIR, REGISTRY_DB), { readOnly: true });
    // Closed whatever the assertions say: a retry of this test removes the folder, which Windows refuses while it is open.
    try {
      expect(db.prepare("SELECT value FROM registry_meta WHERE key = 'backfill'").get()).toBeUndefined();
      expect((db.prepare("SELECT count(*) AS n FROM threads").get() as { n: number }).n).toBe(0);
    } finally { db.close(); }
    const again = open();
    again.rows.startNow();
    expect(again.rows.health()).toMatchObject({ state: "ready", backfill: { state: "done", rows: 7 } });
    rowsMatchFiles();
  }, 60_000);

  it("another process holding the write lock: the save never waits on it, the row commit gives up after about 100 ms, and the rows catch up after", async () => {
    const { store, rows, botId } = seeded();
    rows.startNow();
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(join(DATA_DIR, REGISTRY_DB))}); db.exec("PRAGMA busy_timeout = 5000"); db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 3000);`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => holder.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("locked")) resolve(); }));
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let at = performance.now();
      expect(() => store.renameTask(botId, store.tasks(botId)[0]!.threadId, "While locked")).not.toThrow();
      const save = performance.now() - at;
      expect(fileOf("bots.json")).toContain("While locked");
      // The row commit runs in a later turn (here, at once): it waits busy_timeout (100 ms) for the lock, then gives up.
      at = performance.now();
      expect(() => rows.flushRows()).not.toThrow();
      const flush = performance.now() - at;
      expect(flush, "the row commit waited busy_timeout, no longer").toBeGreaterThanOrEqual(90);
      expect(save + flush, "a save and its row commit together never wait seconds (about 100 ms here)").toBeLessThan(1500);
      expect(flush, "and gives up: no long wait (a loose bound, for busy CI machines)").toBeLessThan(1000);
      expect(rows.health()).toMatchObject({ stale: true });
      console.info(`thread rows: with another process's write lock, the save took ${Math.round(save)} ms and its row commit ${Math.round(flush)} ms`);
      await new Promise((resolve) => holder.on("exit", resolve));
      store.renameTask(botId, store.tasks(botId)[1]!.threadId, "After the lock");
      rows.flushRows();
      expect(rows.health()).toMatchObject({ stale: false });
      rowsMatchFiles();
    } finally {
      log.mockRestore();
      // Windows will not remove the data folder while the holder still has the database open.
      if (holder.exitCode === null) { holder.kill(); await new Promise((resolve) => holder.on("exit", resolve)); }
    }
  }, 30_000);

  it("a full database (SQLITE_FULL): saves go on, the JSON holds every change, and the rows catch up once there is room", () => {
    const { store, rows, botId } = seeded();
    rows.startNow();
    const db = rows.rows.database!;
    const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    db.exec(`PRAGMA max_page_count = ${pages}`);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 40; i++) {
        expect(() => store.createTask(botId, `Thread with a long title to fill pages ${"x".repeat(400)} ${i}`, false)).not.toThrow();
        rows.flushRows(); // each save's turn
      }
      expect(rows.health().writeFailures).toBeGreaterThan(0);
      expect(rows.health()).toMatchObject({ stale: true, state: "ready" });
      expect(JSON.parse(fileOf("bots.json"))[0].tasks).toHaveLength(45);
      db.exec("PRAGMA max_page_count = 1073741823");
      store.renameTask(botId, store.tasks(botId)[0]!.threadId, "Room again");
      rows.flushRows();
      expect(rows.health()).toMatchObject({ stale: false });
      rowsMatchFiles();
    } finally {
      log.mockRestore();
    }
  });

  it("a database found damaged mid-run (by a commit, or as it reopens after the maintenance flush) is made again from the JSON", async () => {
    const { store, rows, botId } = seeded();
    rows.startNow();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      rowFaults.errcode = 11;
      rowFaults.failNext = "commit";
      expect(() => store.renameTask(botId, store.tasks(botId)[0]!.threadId, "Damaged under me")).not.toThrow();
      rows.flushRows();
      expect(rows.health().state).toBe("waiting");
      await untilReady(rows);
      expect(rows.health()).toMatchObject({ state: "ready" });
      rowsMatchFiles();
      rows.close(); // the maintenance flush (the database is closed before its files are touched: Windows-safe)
      writeFileSync(join(DATA_DIR, REGISTRY_DB), "garbage ".repeat(1000));
      for (const name of REGISTRY_DB_FILES.slice(1)) rmSync(join(DATA_DIR, name), { force: true });
      store.renameTask(botId, store.tasks(botId)[1]!.threadId, "After the maintenance flush");
      rows.flushRows();
      await untilReady(rows);
      expect(rows.health()).toMatchObject({ state: "ready" });
      rowsMatchFiles();
    } finally {
      log.mockRestore();
    }
  });

  it("keeps registry.db, its log and its shared memory in a folder with spaces and non-ASCII names, and removes all of them", () => {
    const dir = join(DATA_DIR, "Ünïcode folder with spaces", "Données");
    mkdirSync(dir, { recursive: true });
    const owner = serializeOwner({ id: "b", tasks: [{ threadId: "t1", title: "Ein Faden" }] } as never, BOT_PERSISTENCE as never);
    const texts = { owners: [owner], identity: foldIdentity([owner]) };
    const rows = new RowRegistry(dir, { file: function* (file) { yield; return file === "bots" ? texts : { owners: [], identity: foldIdentity([]) }; }, parsed: () => true }, { version: "test", log: () => {} });
    rows.start();
    rows.finishWork();
    expect(rows.snapshot()).toMatchObject({ state: "ready", rows: 1 });
    for (const name of [REGISTRY_DB, `${REGISTRY_DB}-wal`, `${REGISTRY_DB}-shm`]) expect(existsSync(join(dir, name)), name).toBe(true);
    rows.close();
    removeRegistryDb(dir);
    for (const name of REGISTRY_DB_FILES) expect(existsSync(join(dir, name)), name).toBe(false);
  });

  it("the backfill runs in slices of about 5 ms, and saves made between its slices are in the rows when it ends", async () => {
    const { store, rows, botId } = seeded();
    const template = store.tasks(botId)[0]!;
    store.patchBot(botId, { tasks: [...store.tasks(botId), ...Array.from({ length: 4000 }, (_, i) => ({ ...structuredClone(template), threadId: `bulk-${i}`, title: `Bulk ${i} ${"x".repeat(300)}` }))] } as never);
    flushLaterSaves();
    rows.retire();
    closeMessageDb();
    const again = open();
    again.rows.start();
    let turns = 0, saves = 0;
    while (again.rows.health().state !== "ready" && turns < 2000) {
      await tick();
      turns++;
      // Saves land between slices: a rename, a new thread, a deletion.
      if (saves < 9) {
        const tasks = again.store.tasks(botId);
        if (saves % 3 === 0) again.store.renameTask(botId, tasks[saves]!.threadId, `Renamed during the backfill ${saves}`);
        else if (saves % 3 === 1) again.store.createTask(botId, `Created during the backfill ${saves}`, false);
        else again.store.deleteTask(botId, tasks.at(-1)!.threadId);
        saves++;
      }
    }
    expect(saves, "saves landed while the backfill was still running").toBeGreaterThan(2);
    for (let i = 0; i < 20; i++) await tick(); // the deferred flush
    expect(again.rows.health()).toMatchObject({ state: "ready", stale: false });
    expect(again.rows.health().longestSliceMs, "no slice of the backfill ran far past its 5 ms (loose, for busy CI machines)").toBeLessThan(250);
    rowsMatchFiles();
  }, 60_000);
});
