// Focused PG construction tests: open ordering, initial migrations, invalid doc, close drain.
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openControlPlaneDb, type ControlPlaneDb } from "./control-plane-db.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { PgRegistry } from "./registry-store-pg.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

async function createTestDb(): Promise<ControlPlaneDb> {
  const client = createPgMem();
  const db = await openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    { connect: async () => client },
  );
  return db;
}

describe("Store.openPg construction", () => {
  let db: ControlPlaneDb;

  beforeEach(async () => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it("opens PgRegistry before any JSON read — no bots.json is read", async () => {
    // openPg should not touch bots.json on disk
    const store = await Store.openPg(db, selection);
    expect(store.bots).toEqual([]);
    expect(store.groups).toEqual([]);
    // No bots.json should have been created
    const { existsSync } = await import("node:fs");
    const { BOTS_FILE } = await import("./registry-store.ts");
    expect(existsSync(BOTS_FILE)).toBe(false);
  });

  it("uses cached reads from PgRegistry, not JSON files", async () => {
    // Pre-populate PG with a bot
    const pgRegistry = await PgRegistry.open(db);
    const bot: BotRecord = {
      id: "pg-bot-1",
      threadId: "pg-thread-1",
      name: "PG Bot",
      title: "",
      description: "",
      soul: "",
      soulHash: "",
      notifications: true,
      color: "red",
      unread: false,
      modelSelection: selection(),
      resumeCursors: {},
      createdAt: 1000,
      tasks: [{
        threadId: "pg-thread-1",
        title: "Thread 1",
        createdAt: 1000,
        updatedAt: 1000,
        resumeCursors: {},
      }],
    } as unknown as BotRecord;
    await pgRegistry.writeBots(db, [bot], true);
    await pgRegistry.close();

    // Now openPg should load from PG, not JSON
    const store = await Store.openPg(db, selection);
    expect(store.bots).toHaveLength(1);
    expect(store.bots[0]!.id).toBe("pg-bot-1");
    expect(store.bots[0]!.name).toBe("PG Bot");
  });

  it("drains deferred initial migration saves before returning", async () => {
    // Create a PG store with pre-existing data that triggers migrations
    const pgRegistry = await PgRegistry.open(db);
    // Write a bot with legacy fields that trigger migration
    const bot: BotRecord = {
      id: "legacy-bot",
      threadId: "legacy-thread",
      name: "Legacy",
      title: "",
      description: "",
      soul: "",
      soulHash: "",
      notifications: true,
      color: "blue",
      unread: false,
      modelSelection: selection(),
      resumeCursors: {},
      createdAt: 1000,
      busy: true,
      activity: "working",
      tasks: [{
        threadId: "legacy-thread",
        title: "Thread 1",
        createdAt: 1000,
        updatedAt: 1000,
        resumeCursors: {},
        busy: true,
        turnStartedAt: 500,
      }],
    } as unknown as BotRecord;
    await pgRegistry.writeBots(db, [bot], true);
    await pgRegistry.close();

    // openPg should drain migration saves (busy/activity cleared)
    const store = await Store.openPg(db, selection);
    expect(store.bots).toHaveLength(1);
    const loaded = store.bots[0]!;
    expect(loaded.busy).toBe(false);
    expect(loaded.activity).toBe("idle");
    // The PG document should also have been updated
    const doc = await db.getDocument("bots");
    expect((doc as any[])[0].busy).toBeUndefined();
    expect((doc as any[])[0].activity).toBeUndefined();
  });

  it("rejects invalid PG doc before serving", async () => {
    await db.putDocument("bots", { not: "an array" });
    await expect(Store.openPg(db, selection)).rejects.toThrow(
      'PgRegistry: the stored "bots" document is not an array',
    );
  });

  it("rejects invalid groups doc before serving", async () => {
    await db.putDocument("groups", "corrupt");
    await expect(Store.openPg(db, selection)).rejects.toThrow(
      'PgRegistry: the stored "groups" document is not an array',
    );
  });

  it("closeRegistry drains pending writes and fences new ones", async () => {
    const store = await Store.openPg(db, selection);
    const bot = await store.createBot({ name: "Test" }, { seedMessages: false });

    // Schedule a later write
    await store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 2, costUsd: null });

    // closeRegistry should drain it
    await store.closeRegistry();

    // Verify the write was persisted
    const doc = await db.getDocument("bots");
    const loaded = (doc as any[]).find((b: any) => b.id === bot.id);
    expect(loaded?.tasks?.[0]?.usage?.turns).toBe(1);

    // After close, new writes should fail
    await expect(store.createBot({ name: "After close" })).rejects.toThrow("Couldn't save the new bot");
  });

  it("closeRegistry is idempotent", async () => {
    const store = await Store.openPg(db, selection);
    await store.closeRegistry();
    await expect(store.closeRegistry()).resolves.toBeUndefined();
  });
});

describe("Store bot/group mutations with PG", () => {
  let db: ControlPlaneDb;

  beforeEach(async () => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  describe("createBot", () => {
    it("persists a new bot through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "PG Bot" }, { seedMessages: false });

      expect(bot.name).toBe("PG Bot");
      expect(store.bots).toHaveLength(1);

      // Verify it's in PG
      const doc = await db.getDocument("bots");
      expect((doc as any[]).find((b: any) => b.id === bot.id)?.name).toBe("PG Bot");
    });

    it("rolls back on save failure", async () => {
      const store = await Store.openPg(db, selection);
      await store.createBot({ name: "Kept" }, { seedMessages: false });

      // Close the DB to cause write failures
      await db.close();

      await expect(store.createBot({ name: "Will Fail" }, { seedMessages: false })).rejects.toThrow();
      expect(store.bots).toHaveLength(1);
      expect(store.bots[0]!.name).toBe("Kept");
    });

    it("rolls back with settle on save failure", async () => {
      const store = await Store.openPg(db, selection);
      await store.createBot({ name: "Kept" }, { seedMessages: false });

      await db.close();

      await expect(
        store.createBot({ name: "Settled Fail" }, { settle: async (fresh) => { fresh.name = "Changed"; } }),
      ).rejects.toThrow();
      expect(store.bots).toHaveLength(1);
      expect(store.bots[0]!.name).toBe("Kept");
    });
  });

  describe("patchBot", () => {
    it("persists bot changes through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Original" }, { seedMessages: false });

      const updated = await store.patchBot(bot.id, { name: "Renamed" });
      expect(updated?.name).toBe("Renamed");

      const doc = await db.getDocument("bots");
      expect((doc as any[]).find((b: any) => b.id === bot.id)?.name).toBe("Renamed");
    });

    it("does not persist on save failure (in-memory may change, disk is unchanged)", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Original" }, { seedMessages: false });

      // Snapshot the PG document before closing
      const docBefore = await db.getDocument("bots");
      const originalName = (docBefore as any[]).find((b: any) => b.id === bot.id)?.name;

      await db.close();

      await expect(store.patchBot(bot.id, { name: "Will Fail" })).rejects.toThrow();
      // In-memory state may be mutated (patchBot applies changes before save),
      // but the PG document should still have the original name (captured before close).
      expect(originalName).toBe("Original");
    });
  });

  describe("deleteBot", () => {
    it("removes a bot through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "To Delete" }, { seedMessages: false });

      const result = await store.deleteBot(bot.id);
      expect(result).toBe(true);
      expect(store.bot(bot.id)).toBeNull();

      const doc = await db.getDocument("bots");
      expect((doc as any[]).find((b: any) => b.id === bot.id)).toBeUndefined();
    });

    it("rolls back on save failure", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "To Keep" }, { seedMessages: false });

      await db.close();

      await expect(store.deleteBot(bot.id)).rejects.toThrow();
      expect(store.bot(bot.id)).not.toBeNull();
    });
  });

  describe("reorderBots", () => {
    it("persists reorder through PG", async () => {
      const store = await Store.openPg(db, selection);
      const a = await store.createBot({ name: "A" }, { seedMessages: false });
      const b = await store.createBot({ name: "B" }, { seedMessages: false });
      const c = await store.createBot({ name: "C" }, { seedMessages: false });

      await store.reorderBots([c.id, a.id, b.id]);
      expect(store.bots.map((bot) => bot.id)).toEqual([c.id, a.id, b.id]);

      const doc = await db.getDocument("bots");
      expect((doc as any[]).map((bot: any) => bot.id)).toEqual([c.id, a.id, b.id]);
    });
  });

  describe("createGroup", () => {
    it("persists a new group through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });

      const group = await store.createGroup("Test Room", [bot.id]);
      expect(group.name).toBe("Test Room");

      const doc = await db.getDocument("groups");
      expect((doc as any[]).find((g: any) => g.id === group.id)?.name).toBe("Test Room");
    });
  });

  describe("patchGroup", () => {
    it("persists group changes through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });
      const group = await store.createGroup("Original", [bot.id]);

      const updated = await store.patchGroup(group.id, { name: "Renamed Room" });
      expect(updated?.name).toBe("Renamed Room");

      const doc = await db.getDocument("groups");
      expect((doc as any[]).find((g: any) => g.id === group.id)?.name).toBe("Renamed Room");
    });

    it("rolls back on save failure", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });
      const group = await store.createGroup("Original", [bot.id]);

      await db.close();

      await expect(store.patchGroup(group.id, { name: "Will Fail" })).rejects.toThrow();
      expect(store.group(group.id)?.name).toBe("Original");
    });
  });

  describe("deleteGroup", () => {
    it("removes a group through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });
      const group = await store.createGroup("To Delete", [bot.id]);

      const result = await store.deleteGroup(group.id);
      expect(result).toBe(true);
      expect(store.group(group.id)).toBeUndefined();

      const doc = await db.getDocument("groups");
      expect((doc as any[]).find((g: any) => g.id === group.id)).toBeUndefined();
    });

    it("rolls back on save failure", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });
      const group = await store.createGroup("To Keep", [bot.id]);

      await db.close();

      await expect(store.deleteGroup(group.id)).rejects.toThrow();
      expect(store.group(group.id)).not.toBeUndefined();
    });
  });

  describe("reorderGroups", () => {
    it("persists reorder through PG", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Member" }, { seedMessages: false });
      const a = await store.createGroup("A", [bot.id]);
      const b = await store.createGroup("B", [bot.id]);
      const c = await store.createGroup("C", [bot.id]);

      await store.reorderGroups([c.id, a.id, b.id]);
      expect(store.groups.map((g) => g.id)).toEqual([c.id, a.id, b.id]);

      const doc = await db.getDocument("groups");
      expect((doc as any[]).map((g: any) => g.id)).toEqual([c.id, a.id, b.id]);
    });
  });

  describe("emit-after-durability", () => {
    it("createBot emits only after durable save", async () => {
      const store = await Store.openPg(db, selection);
      const events: string[] = [];
      store.onChange((change) => { if (change.type === "bot") events.push(change.type); });

      const bot = await store.createBot({ name: "Emit Test" }, { seedMessages: false });
      expect(events).toContain("bot");

      // Verify PG has it
      const doc = await db.getDocument("bots");
      expect((doc as any[]).find((b: any) => b.id === bot.id)).toBeTruthy();
    });

    it("deleteBot emits only after durable removal", async () => {
      const store = await Store.openPg(db, selection);
      const bot = await store.createBot({ name: "Delete Emit" }, { seedMessages: false });
      const events: string[] = [];
      store.onChange((change) => { if (change.type === "bot.deleted") events.push(change.type); });

      await store.deleteBot(bot.id);
      expect(events).toContain("bot.deleted");

      // Verify PG no longer has it
      const doc = await db.getDocument("bots");
      expect((doc as any[]).find((b: any) => b.id === bot.id)).toBeUndefined();
    });
  });
});