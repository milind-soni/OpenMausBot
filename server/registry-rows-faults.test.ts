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
    rows.start();
    rows.retire();
    closeMessageDb();
    const killed = child("save");
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    expect(fileOf("bots.json"), "the JSON was renamed before the crash").toContain("Renamed just before the crash");
    expect(storedIdentity(), "the rows' identity is the file's before the save").not.toBe(fileIdentity());
    const again = open();
    again.rows.start();
    expect(again.rows.health()).toMatchObject({ state: "ready", backfill: { state: "done" } });
    expect(storedIdentity()).toBe(fileIdentity());
    rowsMatchFiles();
  }, 60_000);

  it("a crash inside the first backfill leaves no marker, and the next start backfills again", () => {
    seeded();
    activeThreadRows()!.retire();
    closeMessageDb();
    const killed = child("backfill");
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const db = new DatabaseSync(join(DATA_DIR, REGISTRY_DB), { readOnly: true });
    expect(db.prepare("SELECT value FROM registry_meta WHERE key = 'backfill'").get()).toBeUndefined();
    expect((db.prepare("SELECT count(*) AS n FROM threads").get() as { n: number }).n).toBe(0);
    db.close();
    const again = open();
    again.rows.start();
    expect(again.rows.health()).toMatchObject({ state: "ready", backfill: { state: "done", rows: 7 } });
    rowsMatchFiles();
  }, 60_000);

  it("another process holding the write lock: the save waits out busy_timeout, never throws, and the rows catch up after", async () => {
    const { store, rows, botId } = seeded();
    rows.start();
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(join(DATA_DIR, REGISTRY_DB))}); db.exec("PRAGMA busy_timeout = 5000"); db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 7000);`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => holder.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("locked")) resolve(); }));
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const at = Date.now();
      expect(() => store.renameTask(botId, store.tasks(botId)[0]!.threadId, "While locked")).not.toThrow();
      const waited = Date.now() - at;
      expect(waited, "the save waited for the lock (busy_timeout = 5000)").toBeGreaterThan(4_000);
      expect(fileOf("bots.json")).toContain("While locked");
      expect(rows.health()).toMatchObject({ stale: true });
      console.info(`thread rows: a save waited ${waited} ms on another process's write lock`);
      await new Promise((resolve) => holder.on("exit", resolve));
      store.renameTask(botId, store.tasks(botId)[1]!.threadId, "After the lock");
      expect(rows.health()).toMatchObject({ stale: false });
      rowsMatchFiles();
    } finally {
      log.mockRestore();
      holder.kill();
    }
  }, 30_000);

  it("a full database (SQLITE_FULL): saves go on, the JSON holds every change, and the rows catch up once there is room", () => {
    const { store, rows, botId } = seeded();
    rows.start();
    const db = rows.rows.database!;
    const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    db.exec(`PRAGMA max_page_count = ${pages}`);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 40; i++) expect(() => store.createTask(botId, `Thread with a long title to fill pages ${"x".repeat(400)} ${i}`, false)).not.toThrow();
      expect(rows.health().writeFailures).toBeGreaterThan(0);
      expect(rows.health()).toMatchObject({ stale: true, state: "ready" });
      expect(JSON.parse(fileOf("bots.json"))[0].tasks).toHaveLength(45);
      db.exec("PRAGMA max_page_count = 1073741823");
      store.renameTask(botId, store.tasks(botId)[0]!.threadId, "Room again");
      expect(rows.health()).toMatchObject({ stale: false });
      rowsMatchFiles();
    } finally {
      log.mockRestore();
    }
  });

  it("a database found damaged mid-run (by a commit, or as it reopens after the maintenance flush) is made again from the JSON", async () => {
    const { store, rows, botId } = seeded();
    rows.start();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      rowFaults.errcode = 11;
      rowFaults.failNext = "commit";
      expect(() => store.renameTask(botId, store.tasks(botId)[0]!.threadId, "Damaged under me")).not.toThrow();
      expect(rows.health().state).toBe("waiting");
      await tick();
      expect(rows.health()).toMatchObject({ state: "ready" });
      rowsMatchFiles();
      rows.close(); // the maintenance flush
      writeFileSync(join(DATA_DIR, REGISTRY_DB), "garbage ".repeat(1000));
      for (const name of REGISTRY_DB_FILES.slice(1)) rmSync(join(DATA_DIR, name), { force: true });
      store.renameTask(botId, store.tasks(botId)[1]!.threadId, "After the maintenance flush");
      await tick();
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
    const rows = new RowRegistry(dir, { file: (file) => (file === "bots" ? texts : { owners: [], identity: foldIdentity([]) }), parsed: () => true }, { version: "test", log: () => {} });
    rows.start();
    expect(rows.snapshot()).toMatchObject({ state: "ready", rows: 1 });
    for (const name of [REGISTRY_DB, `${REGISTRY_DB}-wal`, `${REGISTRY_DB}-shm`]) expect(existsSync(join(dir, name)), name).toBe(true);
    rows.close();
    removeRegistryDb(dir);
    for (const name of REGISTRY_DB_FILES) expect(existsSync(join(dir, name)), name).toBe(false);
  });
});
