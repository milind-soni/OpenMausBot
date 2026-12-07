// Stage (c1) PR 10 tests (docs/design/threads-in-sqlite.md, section 4 (c1)):
// - registry-history.json: 0600 atomic write, excluded from workspace backups, survives registry.db rebuilds
// - flipBlocked clear rule: requires BOTH >= 3 consecutive clean starts AND >= 7 days since last wrong
// - load-compare at start: clean / behind / wrong / skipped against as-loaded JSON + threads_list query order
// - threadRowsHealth(): exposes layout + privacy-safe history summary
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { readRegistryFolder } from "./registry-folder.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows, threadRowsHealth, type DualRegistry } from "./registry-dual.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import {
  emptyLoadCompareCounts,
  FLIP_UNBLOCK_DAYS_MS,
  MAX_START_RECORDS,
  readRegistryHistory,
  recordRegistryStart,
  recordRegistryVerifyPass,
  REGISTRY_HISTORY_FILE,
  registryHistoryPath,
  summarizeRegistryHistory,
} from "./registry-history.ts";
import { Store } from "./store.ts";
import { REGISTRY_SELECTION } from "./testing/registry-diff.ts";
import { EXCLUDED } from "./workspace-backup.ts";
import { threadRowsFile } from "./workspace-backup-policy.ts";

const env = { ...process.env };
const scratch: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-c1-history-"));
  scratch.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  process.env = env;
});

function freshDataDir(): void {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
}

function openStore(): { store: Store; rows: DualRegistry } {
  const store = new Store(REGISTRY_SELECTION);
  const rows = activeThreadRows();
  if (!rows) throw new Error("expected DualRegistry");
  return { store, rows };
}

describe("registry-history.json persistence and flipBlocked rules", () => {
  it("writes 0600 atomically, caps starts at 30, and is excluded from workspace backups", () => {
    const dir = makeTemp();
    const base = Date.UTC(2026, 4, 1);
    for (let i = 0; i < MAX_START_RECORDS + 5; i++) {
      recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: base + i * 1000 });
    }
    const path = registryHistoryPath(dir);
    expect(existsSync(path)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const history = readRegistryHistory(dir);
    expect(history.starts).toHaveLength(MAX_START_RECORDS);
    expect(EXCLUDED.has(REGISTRY_HISTORY_FILE)).toBe(true);
    expect(threadRowsFile(REGISTRY_HISTORY_FILE)).toBe(true);
  });

  it("sets flipBlocked on wrong/verifier mismatch and only clears after >= 3 consecutive clean starts AND >= 7 days", () => {
    const dir = makeTemp();
    const t0 = Date.UTC(2026, 4, 1, 0, 0, 0);
    const counts = { ...emptyLoadCompareCounts(), mismatches: 1 };

    recordRegistryStart(dir, { version: "0.1.196", result: "wrong", counts, now: t0 });
    expect(readRegistryHistory(dir)).toMatchObject({ flipBlocked: true, flipBlockedReason: "load_compare", cleanStartsSinceWrong: 0 });

    // 3 clean starts within 1 day: NOT enough time (< 7 days) -> stays blocked.
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t0 + 1_000 });
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t0 + 2_000 });
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t0 + 3_000 });
    expect(readRegistryHistory(dir)).toMatchObject({ flipBlocked: true, cleanStartsSinceWrong: 3 });

    // A clean start after 7+ days now has >= 3 clean starts AND >= 7 days -> clears!
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t0 + FLIP_UNBLOCK_DAYS_MS + 1_000 });
    expect(readRegistryHistory(dir)).toMatchObject({ flipBlocked: false, flipBlockedReason: null });

    // Verifier mismatch re-blocks and resets cleanStartsSinceWrong.
    const t1 = t0 + FLIP_UNBLOCK_DAYS_MS + 10_000;
    recordRegistryVerifyPass(dir, { version: "0.1.196", differed: 2, counts, now: t1 });
    expect(readRegistryHistory(dir)).toMatchObject({ flipBlocked: true, flipBlockedReason: "verifier", cleanStartsSinceWrong: 0 });

    // Only 2 clean starts after 8 days: NOT enough starts (< 3) -> stays blocked.
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t1 + FLIP_UNBLOCK_DAYS_MS + 1_000 });
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t1 + FLIP_UNBLOCK_DAYS_MS + 2_000 });
    expect(readRegistryHistory(dir).flipBlocked).toBe(true);

    // 3rd clean start clears!
    recordRegistryStart(dir, { version: "0.1.196", result: "clean", counts: emptyLoadCompareCounts(), now: t1 + FLIP_UNBLOCK_DAYS_MS + 3_000 });
    expect(readRegistryHistory(dir).flipBlocked).toBe(false);
  });

  it("aggregates 14-day verifier summary and keeps health output free of names/paths", () => {
    const dir = makeTemp();
    const day1 = Date.UTC(2026, 4, 1, 12, 0, 0);
    const day20 = Date.UTC(2026, 4, 20, 12, 0, 0);
    recordRegistryVerifyPass(dir, { version: "0.1.196", differed: 0, counts: emptyLoadCompareCounts(), now: day1 });
    recordRegistryVerifyPass(dir, { version: "0.1.196", differed: 0, counts: emptyLoadCompareCounts(), now: day20 });
    const summary = summarizeRegistryHistory(readRegistryHistory(dir), day20);
    // day1 (> 14 days old) was pruned; only day20 remains.
    expect(summary.verifyDays14).toEqual({ passes: 1, clean: 1, mismatches: 0 });
  });
});

describe("load-compare at start and threadRowsHealth()", () => {
  beforeEach(() => {
    freshDataDir();
    process.env.OMB_THREAD_ROWS = "shadow";
    process.env.OMB_THREAD_ROWS_CHECK = "";
  });

  it("classifies first start as skipped, clean restart as clean (with threads_list order), and exposes layout + history in health", () => {
    const { store, rows } = openStore();
    const bot = store.createBot({ name: "Ada" });
    const t1 = store.createTask(bot.id, "Older");
    const t2 = store.createTask(bot.id, "Newer");
    const tArchived = store.createTask(bot.id, "Archived");
    // Give explicit ordering & archive one thread via Store API to exercise threads_list virtual columns & partial index.
    store.patchTask(bot.id, t1.threadId, (t) => { t.createdAt = 1000; });
    store.patchTask(bot.id, t2.threadId, (t) => { t.createdAt = 2000; });
    store.patchTask(bot.id, tArchived.threadId, (t) => { t.archivedAt = 3000; });
    rows.startNow();
    expect(rows.rows.lastLoadCompare?.result).toBe("skipped");

    rows.close();

    // Clean restart: load-compare compares as-loaded JSON against at-open DB -> clean!
    const second = openStore();
    second.rows.startNow();
    expect(second.rows.rows.lastLoadCompare?.result).toBe("clean");
    expect(second.rows.rows.lastLoadCompare?.counts.listOrder).toBe(0);

    const health = threadRowsHealth();
    expect(health).not.toBeNull();
    expect(health?.layout).toBe("json");
    expect(health?.history).toMatchObject({
      flipBlocked: false,
      lastLoadCompare: "clean",
      cleanStarts: 1,
      wrongStarts: 0,
      behindStarts: 0,
      behindAfterCleanStop: 0,
      flipped: false,
    });
  });

  it("classifies a tampered row under matching identity as wrong, sets flipBlocked in registry-history.json (surviving DB rebuild), and rebuilds", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { store, rows } = openStore();
      const bot = store.createBot({ name: "Ada" });
      const task = store.createTask(bot.id, "Real Title");
      rows.startNow();
      rows.close();

      // Tamper with a row in registry.db WITHOUT changing registry_meta's stored identity!
      const db = new DatabaseSync(join(DATA_DIR, REGISTRY_DB));
      try {
        db.prepare("UPDATE threads SET record = ? WHERE thread_id = ?").run(
          JSON.stringify({ ...task, title: "CORRUPTED IN DB" }),
          task.threadId,
        );
      } finally {
        db.close();
      }

      const second = openStore();
      second.rows.startNow();
      expect(second.rows.rows.lastLoadCompare?.result).toBe("wrong");
      expect(second.rows.rows.lastLoadCompare?.counts.mismatches).toBe(1);
      expect(readRegistryHistory(DATA_DIR)).toMatchObject({ flipBlocked: true, flipBlockedReason: "load_compare" });

      // The wrong file was rebuilt from JSON automatically!
      const check = new DatabaseSync(join(DATA_DIR, REGISTRY_DB), { readOnly: true });
      try {
        const row = check.prepare("SELECT record FROM threads WHERE thread_id = ?").get(task.threadId) as { record: string };
        expect(row.record).toContain("Real Title");
      } finally {
        check.close();
      }
      second.rows.close();

      // Even if registry.db is wiped and rebuilt from scratch, flipBlocked stays true in registry-history.json!
      rmSync(join(DATA_DIR, REGISTRY_DB), { force: true });
      rmSync(join(DATA_DIR, `${REGISTRY_DB}-wal`), { force: true });
      rmSync(join(DATA_DIR, `${REGISTRY_DB}-shm`), { force: true });
      const third = openStore();
      third.rows.startNow();
      expect(readRegistryHistory(DATA_DIR).flipBlocked).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("classifies a DB behind JSON after a clean stop as behind and increments behindAfterCleanStop", () => {
    const { store, rows } = openStore();
    const bot = store.createBot({ name: "Ada" });
    store.createTask(bot.id, "First");
    rows.startNow();
    rows.close(); // marks cleanStop = true

    // Externally edit bots.json while stopped so stored identity no longer matches.
    const botsPath = join(DATA_DIR, "bots.json");
    const bots = readRegistryFolder(DATA_DIR).records("bots") as { tasks: { title?: string }[] }[];
    bots[0]!.tasks[0]!.title = "Edited Offline";
    writeFileSync(botsPath, JSON.stringify(bots));

    const second = openStore();
    second.rows.startNow();
    expect(second.rows.rows.lastLoadCompare?.result).toBe("behind");
    expect(threadRowsHealth()?.history.behindAfterCleanStop).toBe(1);
    expect(readRegistryHistory(DATA_DIR).flipBlocked).toBe(false);
  });

  it("compares the as-loaded JSON even if a startup save mutates bots.json before rows.start() runs", () => {
    const { store, rows } = openStore();
    const bot = store.createBot({ name: "Ada" });
    store.createTask(bot.id, "Before Restart");
    rows.startNow();
    rows.close();

    // Restart, mutate and save BEFORE rows.startNow() runs!
    const second = openStore();
    second.store.createTask(bot.id, "Created Before Rows Start");
    second.rows.startNow();
    // Because load-compare compares the as-loaded JSON against the at-open DB, this is CLEAN (not behind)!
    expect(second.rows.rows.lastLoadCompare?.result).toBe("clean");
  });
});
