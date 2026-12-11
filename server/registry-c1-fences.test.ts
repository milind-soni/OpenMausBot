// Stage (c1) PR 11 tests (docs/design/threads-in-sqlite.md, sections 2 & 4 (c1)):
// - Schema version 2 virtual columns (untyped) & indexes (threads_list, threads_opened_by, threads_creation_key),
//   disposable v1 -> v2 upgrade, and v3 left byte-for-byte untouched.
// - `mayDiscardRows(dataDir)` & `folderState(dataDir)` fencing all six stage-(b) discard/rebuild paths + doctor,
//   plus moving damaged databases aside (`registry.db.damaged-<time>`) instead of deleting them.
// - Folder state inspected BEFORE OMB_THREAD_ROWS or remote rowsOff, and refreshed flags never retiring a flipped run.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { serverVersion } from "./environment.ts";
import { closeMessageDb } from "./message-db.ts";
import { registryDbCheck } from "./doctor/checks/registry-db.ts";
import { openRegistryDb, REGISTRY_DB, REGISTRY_DB_VERSION, RegistryDbVersionError } from "./registry-db.ts";
import { activeFlippedRegistry, activeThreadRows, applyThreadRowsSwitch, closeThreadRows, createRegistry } from "./registry-dual.ts";
import { RowRegistry, rowFaults } from "./registry-rows.ts";
import { folderState, mayDiscardRows } from "./registry-state.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";
import { threadRowsFlagCachePath } from "./thread-rows/flag.ts";
import { threadRowsSwitch } from "./thread-rows-switch.ts";

const env = { ...process.env };
const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-c1-fences-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  process.env = env;
});

function* once<T>(value: T) { yield; return value; }
const ownerText = (id: string, tasks: string[], ids: string[], hash: string) => ({
  id,
  head: "",
  tail: "",
  tasks,
  ids,
  split: false,
  objects: [],
  hash,
});

function freshDataDir(): void {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
}

describe("schema version 2 (virtual columns, indexes, v1 upgrade, v3 untouched)", () => {
  it("creates version 2 with untyped virtual columns and threads_list/opened_by/creation_key indexes", () => {
    const dir = makeTemp();
    const db = openRegistryDb(dir);
    try {
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(version).toBe(REGISTRY_DB_VERSION);
      expect(version).toBe(2);

      // Odd values (string timestamp, fraction, missing fields) must never fail a commit.
      const insert = db.prepare("INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
      insert.run("t1", "bot", "b1", 0, JSON.stringify({ threadId: "t1", createdAt: 100, lastThreadOrderAt: 500, pinned: true, openedBy: { threadId: "parent-1" }, creationKey: "k1" }));
      insert.run("t2", "bot", "b1", 1, JSON.stringify({ threadId: "t2", createdAt: "odd-string-ts", closedBy: { at: 222.5 } }));
      insert.run("t3", "bot", "b1", 2, JSON.stringify({ threadId: "t3", createdAt: 300, archivedAt: 400 }));
      insert.run("t4", "bot", "b1", 3, JSON.stringify({ threadId: "t4", createdAt: 400, deletedAt: 450 }));
      insert.run("t5", "bot", "b1", 4, JSON.stringify({ threadId: "t5", createdAt: 600, routineRunId: "rr-1" }));

      const cols = db.prepare("SELECT thread_id, order_at, archived_at, closed_at, deleted_at, pinned, opened_by, creation_key FROM threads ORDER BY seq").all() as Record<string, unknown>[];
      expect(cols[0]).toMatchObject({ thread_id: "t1", order_at: 500, archived_at: null, closed_at: null, deleted_at: null, pinned: 1, opened_by: "parent-1", creation_key: "k1" });
      expect(cols[1]).toMatchObject({ thread_id: "t2", order_at: "odd-string-ts", closed_at: 222.5, pinned: 0 });
      expect(cols[2]).toMatchObject({ thread_id: "t3", archived_at: 400 });
      expect(cols[3]).toMatchObject({ thread_id: "t4", deleted_at: 450 });

      // Partial index threads_list is chosen by SQLite for active non-archived non-routine listing.
      const planRows = db.prepare(
        "EXPLAIN QUERY PLAN SELECT thread_id FROM threads WHERE owner_kind = 'bot' AND owner_id = 'b1' AND deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL ORDER BY order_at DESC, seq LIMIT 20"
      ).all() as { detail: string }[];
      expect(planRows.map((r) => r.detail).join(" ")).toContain("threads_list");

      // Duplicate creation_key is allowed (index is intentionally not UNIQUE).
      insert.run("t6", "bot", "b1", 5, JSON.stringify({ threadId: "t6", createdAt: 700, creationKey: "k1" }));
      const byKey = db.prepare("SELECT thread_id FROM threads WHERE owner_kind = 'bot' AND owner_id = 'b1' AND creation_key = 'k1' ORDER BY seq").all() as { thread_id: string }[];
      expect(byKey.map((r) => r.thread_id)).toEqual(["t1", "t6"]);
    } finally {
      db.close();
    }
  });

  it("upgrades disposable version 1 to version 2 and clears backfill/identities", () => {
    const dir = makeTemp();
    const raw = new DatabaseSync(join(dir, REGISTRY_DB));
    raw.exec(`
      CREATE TABLE threads (thread_id TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, seq INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO threads VALUES ('old-t', 'bot', 'b1', 0, '{}');
      INSERT INTO registry_meta VALUES ('backfill', '{"state":"done"}');
      INSERT INTO registry_meta VALUES ('identity.bots', 'abc');
      PRAGMA user_version = 1;
    `);
    raw.close();

    const upgraded = openRegistryDb(dir);
    try {
      expect((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
      expect((upgraded.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n).toBe(0);
      expect(upgraded.prepare("SELECT value FROM registry_meta WHERE key = 'backfill'").get()).toBeUndefined();
      expect(upgraded.prepare("SELECT value FROM registry_meta WHERE key = 'identity.bots'").get()).toBeUndefined();
      // Virtual column order_at now exists.
      expect(() => upgraded.prepare("SELECT order_at, opened_by, creation_key FROM threads").all()).not.toThrow();
    } finally {
      upgraded.close();
    }
  });

  it("leaves a version-3 (flipped) database byte-for-byte untouched", () => {
    const dir = makeTemp();
    const db = openRegistryDb(dir);
    db.exec("INSERT INTO registry_meta VALUES ('layout', 'rows')");
    db.exec("PRAGMA user_version = 3");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const before = readFileSync(join(dir, REGISTRY_DB));

    expect(() => openRegistryDb(dir)).toThrow(RegistryDbVersionError);
    expect(readFileSync(join(dir, REGISTRY_DB)).equals(before)).toBe(true);
  });
});

describe("mayDiscardRows and folderState", () => {
  it("refuses discard when user_version >= 3, layout != json, or records carry threadsIn", () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [{ threadId: "t1" }] }]));
    const db = openRegistryDb(dir);
    db.exec("INSERT INTO registry_meta VALUES ('layout', 'json')");
    db.close();
    expect(folderState(dir).flipped).toBe(false);
    expect(mayDiscardRows(dir)).toBe(true);

    // layout = "flipping" -> flipped, no discard
    const dbFlip = new DatabaseSync(join(dir, REGISTRY_DB));
    dbFlip.exec("UPDATE registry_meta SET value = 'flipping' WHERE key = 'layout'");
    dbFlip.close();
    expect(folderState(dir).flipped).toBe(true);
    expect(mayDiscardRows(dir)).toBe(false);

    // user_version = 3 -> flipped, no discard
    const dbV3 = new DatabaseSync(join(dir, REGISTRY_DB));
    dbV3.exec("UPDATE registry_meta SET value = 'json' WHERE key = 'layout'; PRAGMA user_version = 3;");
    dbV3.close();
    expect(folderState(dir).flipped).toBe(true);
    expect(mayDiscardRows(dir)).toBe(false);

    // threadsIn on a record -> flipped, no discard even if DB is v2 json
    const dbV2 = new DatabaseSync(join(dir, REGISTRY_DB));
    dbV2.exec("PRAGMA user_version = 2;");
    dbV2.close();
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", threadsIn: { generation: 1 } }]));
    expect(folderState(dir).flipped).toBe(true);
    expect(mayDiscardRows(dir)).toBe(false);
  });

  it("when registry.db is damaged, permits discard only when JSON parses with all non-DM records inline and no threadsIn", () => {
    const dir = makeTemp();
    writeFileSync(join(dir, REGISTRY_DB), "corrupt bytes ".repeat(300));

    // Inline bots + DM room (no tasks) + regular room (with tasks) -> disposable
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [{ threadId: "t1" }] }]));
    writeFileSync(join(dir, "groups.json"), JSON.stringify([{ id: "dm1", dm: true }, { id: "g1", tasks: [] }]));
    expect(mayDiscardRows(dir)).toBe(true);

    // Bot missing inline tasks -> NOT disposable
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1" }]));
    expect(mayDiscardRows(dir)).toBe(false);

    // Malformed JSON -> NOT disposable
    writeFileSync(join(dir, "bots.json"), "{not json");
    expect(mayDiscardRows(dir)).toBe(false);

    // threadsIn present -> NOT disposable
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [], threadsIn: { generation: 2 } }]));
    expect(mayDiscardRows(dir)).toBe(false);
  });
});

describe("all six stage-(b) discard/rebuild paths & doctor are fenced by mayDiscardRows", () => {
  beforeEach(() => {
    freshDataDir();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "";
    rowFaults.failNext = null;
    rowFaults.errcode = 13;
    rowFaults.beforeCommit = null;
  });

  it("moves a damaged unflipped registry.db aside to registry.db.damaged-* instead of deleting it", () => {
    const dir = makeTemp();
    const corrupt = Buffer.from("not a sqlite database ".repeat(300));
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [{ threadId: "t1", title: "Hi" }] }]));
    writeFileSync(join(dir, REGISTRY_DB), corrupt);

    const rows = new RowRegistry(dir, {
      file: (f) => once(f === "bots" ? { owners: [ownerText("b1", ['{"threadId":"t1","title":"Hi"}'], ["t1"], "h1")], identity: "id1" } : undefined),
      parsed: () => true,
    }, { version: "0.1.198", log: () => {} });
    rows.start();
    rows.finishWork();
    expect(rows.snapshot().state).toBe("ready");
    rows.close();

    const moved = readdirSync(dir).filter((name) => name.startsWith(`${REGISTRY_DB}.damaged-`));
    expect(moved.length).toBe(1);
    expect(readFileSync(join(dir, moved[0]!)).equals(corrupt)).toBe(true);
  });

  it("path 1 (open) & doctor: leaves a damaged registry.db untouched when bots.json carries threadsIn", () => {
    const dir = makeTemp();
    const corrupt = Buffer.from("damaged flipped db ".repeat(300));
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", threadsIn: { generation: 4 } }]));
    writeFileSync(join(dir, REGISTRY_DB), corrupt);

    const rows = new RowRegistry(dir, { file: () => once(undefined), parsed: () => true }, { version: "0.1.198", log: () => {} });
    rows.start();
    expect(rows.snapshot().state).toBe("failed");
    expect(readFileSync(join(dir, REGISTRY_DB)).equals(corrupt)).toBe(true);
    expect(readdirSync(dir).some((n) => n.startsWith(`${REGISTRY_DB}.damaged-`))).toBe(false);

    // Doctor also refuses to mark it fixable or delete it.
    const ctx = { dataDir: dir, version: "0.1.198", mode: "command" as const, now: Date.now, startedAt: Date.now(), pidAlive: () => false };
    const finding = registryDbCheck().check(ctx);
    expect(finding).toMatchObject({ status: "problem", fixable: false });
    const msg = registryDbCheck().fix!(ctx, finding, { copy: () => {} } as never);
    expect(msg).toMatch(/Left registry\.db alone/);
    expect(existsSync(join(dir, REGISTRY_DB))).toBe(true);
  });

  it("path 4 (rebuild clear): refuses DELETE FROM threads when layout is rows and backfill is missing", () => {
    const dir = makeTemp();
    const db = openRegistryDb(dir);
    db.exec(`
      INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES ('keep-t', 'bot', 'b1', 0, '{"threadId":"keep-t"}');
      INSERT INTO registry_meta VALUES ('layout', 'rows');
    `);
    db.close();

    const rows = new RowRegistry(dir, { file: () => once({ owners: [], identity: "empty" }), parsed: () => true }, { version: "0.1.198", log: () => {} });
    rows.start();
    rows.finishWork();
    expect(rows.snapshot().state).toBe("off");
    rows.close();

    const check = new DatabaseSync(join(dir, REGISTRY_DB), { readOnly: true });
    try {
      const ids = (check.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[]).map((r) => r.thread_id);
      expect(ids).toEqual(["keep-t"]);
    } finally {
      check.close();
    }
  });

  it("paths 2 (failed corrupt), 5 (flush deleteOwner), and 6 (repairWork deleteOwner): refuse to discard rows when folder flips", () => {
    const dir = makeTemp();
    const owner = ownerText("b1", ['{"threadId":"t1"}'], ["t1"], "h1");
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [{ threadId: "t1" }] }]));

    const rows = new RowRegistry(dir, {
      file: (f) => once(f === "bots" ? { owners: [owner], identity: "id1" } : undefined),
      parsed: () => true,
    }, { version: "0.1.198", log: () => {} });
    rows.start();
    rows.finishWork();
    expect(rows.snapshot().state).toBe("ready");

    // Now mark bots.json as carrying threadsIn (folder flipped).
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", threadsIn: { generation: 2 } }]));

    // Path 5: flush where owner b1 disappeared from the file must NOT delete b1's rows.
    rows.flush([{ file: "bots", owners: [], identityOf: () => "empty" }]);
    const afterFlush = rows.database!.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[];
    expect(afterFlush.map((r) => r.thread_id)).toEqual(["t1"]);

    // Path 6: verifier repair where owner b1 is absent from memory must NOT delete b1's rows.
    let repairDone = false;
    rows.repair("bot", "b1", () => once(null), () => undefined, () => { repairDone = true; });
    rows.finishWork();
    expect(repairDone).toBe(true);
    const afterRepair = rows.database!.prepare("SELECT thread_id FROM threads").all() as { thread_id: string }[];
    expect(afterRepair.map((r) => r.thread_id)).toEqual(["t1"]);

    // Path 2: corrupt-looking SQLite write failure must NOT move/delete registry.db when mayDiscardRows is false.
    rowFaults.failNext = "commit";
    rowFaults.errcode = 11;
    rows.flush([{ file: "bots", owners: [ownerText("b1", ['{"threadId":"t1","title":"X"}'], ["t1"], "h2")], identityOf: () => "id2" }]);
    expect(rows.snapshot().state).toBe("failed");
    expect(existsSync(join(dir, REGISTRY_DB))).toBe(true);
    expect(readdirSync(dir).some((n) => n.startsWith(`${REGISTRY_DB}.damaged-`))).toBe(false);
    rows.retire();
  });
});

describe("folder state is decided BEFORE any switch", () => {
  beforeEach(() => {
    freshDataDir();
    process.env.OMB_THREAD_ROWS = "";
    process.env.OMB_THREAD_ROWS_CHECK = "";
  });

  it("ignores OMB_THREAD_ROWS=off (with one log line) and remote rowsOff (version or *) for a flipped folder", () => {
    const logs: string[] = [];
    const decidedEnvOff = threadRowsSwitch({
      env: { OMB_THREAD_ROWS: "off" },
      version: "0.1.198",
      remoteRowsOff: () => true,
      flipped: true,
      log: (line) => logs.push(line),
    });
    expect(decidedEnvOff).toEqual({ mode: "shadow", source: "flipped folder" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("OMB_THREAD_ROWS=off is ignored");

    const decidedRemoteOff = threadRowsSwitch({
      env: {},
      version: "0.1.198",
      remoteRowsOff: () => true,
      flipped: true,
      log: (line) => logs.push(line),
    });
    expect(decidedRemoteOff).toEqual({ mode: "shadow", source: "flipped folder" });
    expect(logs).toHaveLength(1);
  });

  it("createRegistry inspects folderState first and applyThreadRowsSwitch never retires a running flipped registry", () => {
    // Prepare a flipped folder (threadsIn on bot record + version-3 DB).
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "b1", name: "Ada", threadId: "t1", threadsIn: { generation: 1 } }]));
    const db = openRegistryDb(DATA_DIR);
    db.exec("INSERT INTO registry_meta VALUES ('layout', 'rows'); PRAGMA user_version = 3;");
    db.close();

    // Even with OMB_THREAD_ROWS=off AND remote flag saying "*", createRegistry keeps rows active with source "flipped folder".
    process.env.OMB_THREAD_ROWS = "off";
    mkdirSync(join(DATA_DIR, "providers", "announcements"), { recursive: true });
    writeFileSync(threadRowsFlagCachePath(DATA_DIR), JSON.stringify({
      fetchedAtMs: Date.now(),
      feed: { updatedAt: "2099-01-01T00:00:00Z", rowsOff: ["*", serverVersion()], flipHold: true },
    }));

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reg = createRegistry(() => ({ bots: [], groups: [] }));
      expect(activeFlippedRegistry()).toBe(reg);
      // Refreshed flag must NEVER retire a flipped registry.
      applyThreadRowsSwitch();
      expect(activeFlippedRegistry()).toBe(reg);
    } finally {
      warn.mockRestore();
      closeThreadRows();
    }
  });

  it("unflipped folder still honours OMB_THREAD_ROWS=off and Store works normally", () => {
    process.env.OMB_THREAD_ROWS = "off";
    const store = new Store(REGISTRY_SELECTION);
    store.createBot({ name: "Ada" }, { seedMessages: false });
    flushLaterSaves();
    expect(activeThreadRows()).toBeNull();
  });
});
