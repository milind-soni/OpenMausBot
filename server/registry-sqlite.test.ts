import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOT_SAFETY_FIELDS, botSafetyDigest, THREAD_SAFETY_FIELDS } from "./bot-safety-digest.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  closeSqliteRegistries,
  createRegistryStore,
  REGISTRY_DB_FILE,
  REGISTRY_STORAGE_ENV,
  SqliteRegistry,
} from "./registry-sqlite.ts";
import { BOTS_FILE, GROUPS_FILE, JsonRegistry, persistedBots, persistedGroups } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store, type BotRecord, type GroupRecord, type TaskRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const bot = (id: string, threads = 3) => ({
  id,
  name: id,
  threadId: `${id}-0`,
  soul: `${id} soul`,
  busy: true,
  activity: "working",
  tasks: Array.from({ length: threads }, (_, t) => ({
    threadId: `${id}-${t}`,
    title: `Thread ${t}`,
    busy: true,
    activity: "working",
    turnStartedAt: 1,
    pinned: t === 0,
  })),
}) as unknown as BotRecord;
const group = (id: string) => ({
  id,
  name: id,
  memberIds: ["a", "b"],
  busyBotId: "a",
  turnStartedAt: 42,
  tasks: [
    { threadId: `${id}-0`, title: "Room Main", pinned: true },
    { threadId: `${id}-1`, title: "Follow-up", pinned: false },
  ],
}) as unknown as GroupRecord;
const owner = (id: string) => ({ kind: "bot", id }) as const;

describe("SqliteRegistry: row-based WAL RegistryStore", () => {
  beforeEach(() => {
    closeSqliteRegistries();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });
  afterEach(() => {
    flushLaterSaves();
    closeSqliteRegistries();
    delete process.env[REGISTRY_STORAGE_ENV];
  });

  it("throws on missing or corrupt legacy files instead of reading as empty", () => {
    const registry = new SqliteRegistry();
    expect(() => registry.loadBots()).toThrow();
    expect(() => registry.loadGroups()).toThrow();

    writeFileSync(BOTS_FILE, "{ not valid json");
    expect(() => registry.loadBots()).toThrow();
    writeFileSync(BOTS_FILE, "{}");
    expect(() => registry.loadBots()).toThrow(/JSON array/);
  });

  it("creates registry.db owner-only (0600), imports legacy bots.json/groups.json, and round-trips byte-for-byte", () => {
    const bots = [bot("a"), bot("b")];
    const groups = [group("g1")];
    writeFileSync(BOTS_FILE, JSON.stringify(bots));
    writeFileSync(GROUPS_FILE, JSON.stringify(groups));

    const first = new SqliteRegistry();
    expect(first.loadBots()).toEqual(bots);
    expect(first.loadGroups()).toEqual(groups);
    if (process.platform !== "win32") expect(statSync(REGISTRY_DB_FILE).mode & 0o777).toBe(0o600);
    first.close();

    // Remove legacy JSON files: the next boot loads cleanly from registry.db with live state stripped.
    rmSync(BOTS_FILE);
    rmSync(GROUPS_FILE);
    const reloaded = new SqliteRegistry();
    expect(JSON.stringify(reloaded.loadBots())).toBe(JSON.stringify(persistedBots(bots)));
    expect(JSON.stringify(reloaded.loadGroups())).toBe(JSON.stringify(persistedGroups(groups)));
  });

  it("re-imports bots.json automatically if an external restore or tool replaces it on disk", () => {
    const registry = new SqliteRegistry();
    registry.writeBots([bot("old")], true);
    registry.close();

    const restored = [bot("restored-1"), bot("restored-2")];
    writeFileSync(BOTS_FILE, JSON.stringify(restored));
    const fresh = new SqliteRegistry();
    expect(fresh.loadBots().map((b) => b.id)).toEqual(["restored-1", "restored-2"]);
  });

  it("serializes ONLY the single changed thread on a thread upsert (O(1) row write)", () => {
    const registry = new SqliteRegistry();
    const bots = Array.from({ length: 50 }, (_, i) => bot(`bot-${i}`, 10));
    const save = () => registry.writeBots(bots, true);
    save();

    bots[17]!.tasks![4]!.title = "Updated single thread";
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      registry.upsertThread(owner("bot-17"), "bot-17-4", "now", save);
      // Only the single changed thread object is serialized (never the 50 bots or 499 untouched threads).
      const threadCalls = stringify.mock.calls.filter(([v]) => v && typeof v === "object" && "threadId" in v && !("soul" in v));
      expect(threadCalls).toHaveLength(1);
      expect((threadCalls[0]![0] as TaskRecord).threadId).toBe("bot-17-4");
    } finally {
      stringify.mockRestore();
    }

    const reloaded = new SqliteRegistry().loadBots();
    expect(JSON.stringify(reloaded)).toBe(JSON.stringify(persistedBots(bots)));
  });

  it("coalesces batch('pass') updates and defers 'later' updates until flush or next durable write", () => {
    const registry = new SqliteRegistry();
    const bots = [bot("a", 2), bot("b", 2)];
    const save = () => registry.writeBots(bots, true);
    save();

    const writeSpy = vi.fn(save);
    registry.batch(() => {
      bots[0]!.tasks![0]!.title = "Pass 1";
      registry.upsertThread(owner("a"), "a-0", "pass", writeSpy);
      bots[1]!.tasks![1]!.title = "Pass 2";
      registry.upsertThread(owner("b"), "b-1", "pass", writeSpy);
      expect(writeSpy).not.toHaveBeenCalled();
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(new SqliteRegistry().loadBots()).toEqual(persistedBots(bots));

    // Deferred ("later") write waits until flushLaterSaves().
    bots[0]!.tasks![1]!.title = "Deferred";
    registry.upsertThread(owner("a"), "a-1", "later", writeSpy);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(new SqliteRegistry().loadBots()[0]!.tasks![1]!.title).toBe("Thread 1");
    flushLaterSaves();
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(new SqliteRegistry().loadBots()[0]!.tasks![1]!.title).toBe("Deferred");
  });

  it("persists an in-place permission revocation on an unnamed bot in the very next save", () => {
    const registry = new SqliteRegistry();
    const bots = [bot("a"), bot("b"), bot("c")];
    Object.assign(bots[1]!, { approvalMode: "full", alwaysAllow: ["Bash(git push)"] });
    Object.assign(bots[2]!.tasks![1]!, { alwaysAllow: ["Bash(rm -rf build)"] });
    const save = () => registry.writeBots(bots, true);
    save();

    for (const revoke of [
      () => { bots[1]!.approvalMode = "ask"; },
      () => { bots[1]!.alwaysAllow = []; },
      () => { delete bots[2]!.tasks![1]!.alwaysAllow; },
      () => { bots[2]!.toolScope = { allow: [], deny: ["native:bash"] } as never; },
    ]) {
      revoke();
      bots[0]!.name = `${bots[0]!.name}.`;
      registry.upsertThread(owner("a"), undefined, "now", save);
      expect(new SqliteRegistry().loadBots()).toEqual(persistedBots(bots));
    }
  });

  it("propagates changedInPlace and handles deleteOwner atomically", () => {
    const registry = new SqliteRegistry();
    const bots = [bot("a"), bot("b")];
    const save = () => registry.writeBots(bots, true);
    save();

    bots[1]!.tasks![0]!.title = "In place";
    registry.changedInPlace(owner("b"));
    bots[0]!.tasks![0]!.title = "Trigger";
    registry.upsertThread(owner("a"), "a-0", "now", save);
    expect(new SqliteRegistry().loadBots()[1]!.tasks![0]!.title).toBe("In place");

    const remaining = [bots[0]!];
    registry.deleteOwner(owner("b"), () => registry.writeBots(remaining, false));
    expect(new SqliteRegistry().loadBots().map((b) => b.id)).toEqual(["a"]);
  });

  it("selects SqliteRegistry via OMB_REGISTRY_STORAGE=sqlite and defaults to JsonRegistry", () => {
    delete process.env[REGISTRY_STORAGE_ENV];
    expect(createRegistryStore()).toBeInstanceOf(JsonRegistry);
    process.env[REGISTRY_STORAGE_ENV] = "sqlite";
    expect(createRegistryStore()).toBeInstanceOf(SqliteRegistry);
  });

  it("runs a full Store lifecycle (100 bots, rooms, mixed mutations, reorder, delete, reload) without writing bots.json", () => {
    process.env[REGISTRY_STORAGE_ENV] = "sqlite";
    const store = new Store(selection);
    for (let i = 0; i < 40; i++) store.createBot({ name: `Bot ${i}`, section: i % 3 ? "Ops" : undefined }, { seedMessages: false });
    for (let i = 0; i < 40; i += 5) store.createTask(store.bots[i]!.id, `Extra ${i}`);
    const room = store.createGroup("Launch", [store.bots[0]!.id, store.bots[1]!.id], false, "Ops");
    const roomThread = store.createGroupTask(room.id, "Follow-up", false)!;
    store.patchGroupTask(room.id, roomThread.threadId, { pinned: true });

    const live = () => JSON.stringify(persistedBots(store.bots));
    for (let round = 0; round < 3; round++) {
      for (let i = round; i < 40; i += 7) {
        const target = store.bots[i]!, threadId = target.tasks![0]!.threadId;
        store.patchBot(target.id, { title: `Title ${round}` });
        store.patchTask(target.id, threadId, { title: `Round ${round}` });
        store.markTaskDispatched(target.id, threadId, "claude");
        store.setTaskAskedAt(target.id, threadId, 1_000 + round);
        store.addTaskUsage(target.id, threadId, { input: 10, output: 2, costUsd: null });
      }
      store.reorderBots([store.bots[39]!.id, store.bots[0]!.id]);
    }
    const deletedId = store.bots[20]!.id;
    store.deleteBot(deletedId);
    flushLaterSaves();

    expect(existsSync(BOTS_FILE), "sqlite storage never creates bots.json").toBe(false);
    expect(existsSync(REGISTRY_DB_FILE)).toBe(true);

    const reloaded = new Store(selection);
    expect(persistedBots(reloaded.bots)).toEqual(persistedBots(store.bots));
    expect(persistedGroups(reloaded.groups)).toEqual(persistedGroups(store.groups));
    expect(reloaded.bot(deletedId)).toBeNull();
  });

  it("re-opens cleanly if DATA_DIR is wiped underneath an open SqliteRegistry", () => {
    const registry = new SqliteRegistry();
    registry.writeBots([bot("a")], true);
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
    registry.writeBots([bot("b")], true);
    expect(new SqliteRegistry().loadBots().map((b) => b.id)).toEqual(["b"]);
  });

  it("throws and preserves prior committed rows on a read-only database failure", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const registry = new SqliteRegistry();
    const bots = [bot("a")];
    registry.writeBots(bots, true);
    registry.close();

    // Open while writable, then force SQLite read-only to simulate mid-run write failure and verify clean rollback.
    const ro = new SqliteRegistry();
    try {
      const loaded = ro.loadBots();
      (ro as unknown as { db: { exec(sql: string): void } }).db.exec("PRAGMA query_only = ON");
      loaded[0]!.name = "Should fail";
      expect(() => ro.upsertThread(owner("a"), undefined, "now", () => ro.writeBots(loaded, true))).toThrow();
      (ro as unknown as { db: { exec(sql: string): void } }).db.exec("PRAGMA query_only = OFF");
      // Recovery after failure: subsequent save succeeds cleanly.
      loaded[0]!.name = "Recovered";
      ro.upsertThread(owner("a"), undefined, "now", () => ro.writeBots(loaded, true));
    } finally {
      ro.close();
    }
    expect(new SqliteRegistry().loadBots()[0]!.name).toBe("Recovered");
    // Also verify Store.patchTask rolls back in-memory state when a SQLite write throws.
    process.env[REGISTRY_STORAGE_ENV] = "sqlite";
    const store = new Store(selection);
    const target = store.bots[0]!;
    const db = (store as unknown as { registry: { db: { exec(sql: string): void } } }).registry.db;
    db.exec("PRAGMA query_only = ON");
    try {
      expect(() => store.patchTask(target.id, target.tasks![0]!.threadId, { title: "Must roll back" })).toThrow();
      expect(store.taskByThread(target.id, target.tasks![0]!.threadId)?.title).toBe("Thread 0");
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
  });
});

describe("botSafetyDigest covers every declared bot and thread safety field", () => {
  it("changes whenever any field in BOT_SAFETY_FIELDS or THREAD_SAFETY_FIELDS changes", () => {
    const base = bot("a", 2);
    const baseDigest = botSafetyDigest(base);
    for (const key of BOT_SAFETY_FIELDS) {
      const copy = structuredClone(base) as unknown as Record<string, unknown>;
      copy[key] = key === "alwaysAllow" ? ["Bash(ls)"] : `changed-${key}`;
      expect(botSafetyDigest(copy as unknown as BotRecord), `bot.${key}`).not.toBe(baseDigest);
    }
    for (const key of THREAD_SAFETY_FIELDS) {
      const copy = structuredClone(base);
      (copy.tasks![1] as unknown as Record<string, unknown>)[key] = key === "alwaysAllow" ? ["Bash(pwd)"] : true;
      expect(botSafetyDigest(copy), `task.${key}`).not.toBe(baseDigest);
    }
  });
});
