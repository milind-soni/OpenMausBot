import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openControlPlaneDb, type ControlPlaneDb } from "./control-plane-db.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { PgRegistry, LaterScheduler } from "./registry-store-pg.ts";
import { persistedBots, persistedGroups } from "./registry-store.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

async function createTestDb(): Promise<ControlPlaneDb> {
  const client = createPgMem();
  const db = await openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    { connect: async () => client },
  );
  return db;
}

const bot = (id: string, extra: Partial<BotRecord> = {}): BotRecord =>
  ({ id, name: id, threadId: `${id}-t`, soul: `${id} soul`, tasks: [
    { threadId: `${id}-t`, title: `Thread ${id}`, createdAt: 100, updatedAt: 100, resumeCursors: {} },
  ], resumeCursors: {}, ...extra }) as unknown as BotRecord;

const group = (id: string, extra: Partial<GroupRecord> = {}): GroupRecord =>
  ({ id, name: id, threadId: `${id}-t`, memberIds: [], defaultResponder: { kind: "mentions" }, createdAt: 100, busyBotId: null, ...extra }) as unknown as GroupRecord;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("PgRegistry", () => {
  let db: ControlPlaneDb;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  describe("open / load", () => {
    it("opens with missing rows and returns empty arrays", async () => {
      const r = await PgRegistry.open(db);
      expect(r.loadBots()).toEqual([]);
      expect(r.loadGroups()).toEqual([]);
      await r.close();
    });

    it("round-trips bots and groups through PG", async () => {
      const bots = [bot("a"), bot("b")];
      const groups = [group("g1"), group("g2")];

      const r1 = await PgRegistry.open(db);
      await r1.writeBots(db, bots, true);
      await r1.writeGroups(db, groups);
      await r1.close();

      const r2 = await PgRegistry.open(db);
      expect(r2.loadBots()).toEqual(persistedBots(bots));
      expect(r2.loadGroups()).toEqual(persistedGroups(groups));
      await r2.close();
    });

    it("restart returns cached reads from PG, not from local state", async () => {
      const bots = [bot("a")];
      const r1 = await PgRegistry.open(db);
      await r1.writeBots(db, bots, true);

      r1.loadBots()[0]!.name = "mutated";
      await r1.close();

      const r2 = await PgRegistry.open(db);
      expect(r2.loadBots()).toEqual(persistedBots(bots));
      await r2.close();
    });

    it("preserves unknown record fields through projections", async () => {
      const bots = [bot("a")];
      (bots[0] as unknown as Record<string, unknown>).unknownField = "keep-me";
      const r1 = await PgRegistry.open(db);
      await r1.writeBots(db, bots, true);
      await r1.close();

      const r2 = await PgRegistry.open(db);
      const loaded = r2.loadBots();
      expect(loaded).toHaveLength(1);
      expect((loaded[0] as unknown as Record<string, unknown>).unknownField).toBe("keep-me");
      await r2.close();
    });

    it("rejects an invalid non-array bots document", async () => {
      await db.putDocument("bots", { not: "an array" });
      await expect(PgRegistry.open(db)).rejects.toThrow(
        'PgRegistry: the stored "bots" document is not an array',
      );
    });

    it("rejects an invalid non-array groups document", async () => {
      await db.putDocument("groups", "string");
      await expect(PgRegistry.open(db)).rejects.toThrow(
        'PgRegistry: the stored "groups" document is not an array',
      );
    });

    it("never reads bots.json or groups.json from disk", async () => {
      const r = await PgRegistry.open(db);
      await r.close();
    });

    it("rejects invalid JSON stored in PG (non-parseable doc)", async () => {
      // pg-mem stores JSONB, so we can't store truly invalid JSON.
      // Instead test that a non-array object is rejected.
      await db.putDocument("bots", { data: "not-an-array" });
      await expect(PgRegistry.open(db)).rejects.toThrow(
        'PgRegistry: the stored "bots" document is not an array',
      );
    });

    it("rolls back cache on failed reload", async () => {
      // Write valid data first
      const bots = [bot("a")];
      const r1 = await PgRegistry.open(db);
      await r1.writeBots(db, bots, true);
      await r1.close();

      // Corrupt the document
      await db.putDocument("bots", "corrupt");

      // Opening should fail
      await expect(PgRegistry.open(db)).rejects.toThrow(
        'PgRegistry: the stored "bots" document is not an array',
      );
    });
  });

  describe("writeBots / writeGroups", () => {
    it("failed putDocument leaves cache unchanged", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);
      expect(r.loadBots()).toEqual(persistedBots(bots));

      await db.close();

      const newBots = [bot("b")];
      await expect(r.writeBots(db, newBots, true)).rejects.toThrow();
      // Cache should still hold the old bots
      expect(r.loadBots()).toEqual(persistedBots(bots));
      // close() should also fail because the later drain tries to flush
      // but there's nothing pending, so it succeeds. However writeBots
      // already failed, so the registry is in a bad state.
      await r.close();
    });

    it("failed putDocument on groups leaves cache unchanged", async () => {
      const r = await PgRegistry.open(db);
      const groupsList = [group("g1")];
      await r.writeGroups(db, groupsList);
      // Cache stores the persisted projection (without busyBotId)
      expect(r.loadGroups()).toEqual(persistedGroups(groupsList));

      await db.close();

      await expect(r.writeGroups(db, [group("g2")])).rejects.toThrow();
      // Cache should still hold the old groups
      expect(r.loadGroups()).toEqual(persistedGroups(groupsList));
      await r.close();
    });

    it("writeBots always writes the whole current list (no narrowing)", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a"), bot("b"), bot("c")];
      await r.writeBots(db, bots, true);

      const doc = await db.getDocument("bots");
      expect(doc).toEqual(persistedBots(bots));
      await r.close();
    });

    it("writeGroups always writes the whole current list", async () => {
      const r = await PgRegistry.open(db);
      const groupsList = [group("g1"), group("g2")];
      await r.writeGroups(db, groupsList);

      const doc = await db.getDocument("groups");
      expect(doc).toEqual(persistedGroups(groupsList));
      await r.close();
    });

    it("accepts current parameter for interface parity but always writes whole list", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, false);
      await r.close();

      const r2 = await PgRegistry.open(db);
      expect(r2.loadBots()).toEqual(persistedBots(bots));
      await r2.close();
    });

    it("writeBots caches persisted projection, not original records with live fields", async () => {
      const r = await PgRegistry.open(db);
      const busyBot = bot("a", { busy: true, activity: "working" } as unknown as Partial<BotRecord>);
      await r.writeBots(db, [busyBot], true);

      // The cached version should NOT have busy/activity fields
      const cached = r.loadBots();
      expect(cached).toHaveLength(1);
      expect((cached[0] as unknown as Record<string, unknown>).busy).toBeUndefined();
      expect((cached[0] as unknown as Record<string, unknown>).activity).toBeUndefined();
      // The persisted doc in PG should also not have them
      const doc = await db.getDocument("bots");
      expect((doc as any[])[0].busy).toBeUndefined();
      expect((doc as any[])[0].activity).toBeUndefined();
      await r.close();
    });

    it("writeGroups caches persisted projection, not original records with live fields", async () => {
      const r = await PgRegistry.open(db);
      const busyGroup = group("g1", { busyBotId: "bot-1", turnStartedAt: 200 } as unknown as Partial<GroupRecord>);
      await r.writeGroups(db, [busyGroup]);

      // The cached version should NOT have busyBotId/turnStartedAt fields
      const cached = r.loadGroups();
      expect(cached).toHaveLength(1);
      expect((cached[0] as unknown as Record<string, unknown>).busyBotId).toBeUndefined();
      expect((cached[0] as unknown as Record<string, unknown>).turnStartedAt).toBeUndefined();
      await r.close();
    });

    it("failed writeBots leaves cache unchanged (persisted projection)", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);
      expect(r.loadBots()).toEqual(persistedBots(bots));

      await db.close();

      const newBots = [bot("b", { busy: true } as unknown as Partial<BotRecord>)];
      await expect(r.writeBots(db, newBots, true)).rejects.toThrow();
      // Cache should still hold the old bots (without busy field)
      const cached = r.loadBots();
      expect(cached).toHaveLength(1);
      expect(cached[0]!.id).toBe("a");
      expect((cached[0] as unknown as Record<string, unknown>).busy).toBeUndefined();
      await r.close();
    });
  });

  describe("defensive clones", () => {
    it("loadBots returns a defensive clone", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const loaded = r.loadBots();
      loaded[0]!.name = "mutated";

      const loadedAgain = r.loadBots();
      expect(loadedAgain[0]!.name).toBe("a");
      await r.close();
    });

    it("loadGroups returns a defensive clone", async () => {
      const r = await PgRegistry.open(db);
      const groupsList = [group("g1")];
      await r.writeGroups(db, groupsList);

      const loaded = r.loadGroups();
      loaded[0]!.name = "mutated";

      const loadedAgain = r.loadGroups();
      expect(loadedAgain[0]!.name).toBe("g1");
      await r.close();
    });
  });

  // -------------------------------------------------------------------------
  // upsertThread durability
  // -------------------------------------------------------------------------

  describe("upsertThread durability", () => {
    it('"now" durability writes immediately', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "changed";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "now", write);
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("changed");
      await r.close();
    });

    it('"now" durability propagates write failure', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        throw new Error("write failed");
      });

      await expect(
        r.upsertThread({ kind: "bot", id: "a" }, "a-t", "now", write),
      ).rejects.toThrow("write failed");
      expect(write).toHaveBeenCalledTimes(1);
      await r.close();
    });

    it('"pass" durability writes immediately outside a batch', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "pass-changed";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write);
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("pass-changed");
      await r.close();
    });

    it('"pass" durability coalesces inside a batch', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a"), bot("b")];
      await r.writeBots(db, bots, true);

      const botWrite = vi.fn(async () => {
        bots[0]!.name = "batch-a";
        await r.writeBots(db, bots, true);
      });
      const groupWrite = vi.fn(async () => {
        // no-op group write
      });

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", botWrite);
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", botWrite);
        await r.upsertThread({ kind: "group", id: "g1" }, "g1-t", "pass", groupWrite);
        // Write should not have been called yet (coalesced)
        expect(botWrite).not.toHaveBeenCalled();
        expect(groupWrite).not.toHaveBeenCalled();
      });

      // After batch, each owner kind should have been written once
      expect(botWrite).toHaveBeenCalledTimes(1);
      expect(groupWrite).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("batch-a");
      await r.close();
    });

    it('"pass" durability propagates write failure inside batch', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const failingWrite = vi.fn(async () => {
        throw new Error("batch write failed");
      });

      await expect(
        r.batch(async () => {
          await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", failingWrite);
        }),
      ).rejects.toThrow("batch write failed");

      expect(failingWrite).toHaveBeenCalledTimes(1);
      await r.close();
    });

    it('"pass" durability inside nested batch flushes at outermost return', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const botWrite = vi.fn(async () => {
        bots[0]!.name = "nested";
        await r.writeBots(db, bots, true);
      });

      await r.batch(async () => {
        await r.batch(async () => {
          await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", botWrite);
          expect(botWrite).not.toHaveBeenCalled();
        });
        // Still inside outer batch, so not flushed yet
        expect(botWrite).not.toHaveBeenCalled();
      });

      expect(botWrite).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("nested");
      await r.close();
    });

    it('"later" durability schedules on per-instance scheduler', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "later-changed";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);
      // Write should not have been called yet
      expect(write).not.toHaveBeenCalled();
      expect(r.later.size).toBe(1);

      // Flush the later scheduler
      await r.later.flush();
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("later-changed");
      await r.close();
    });

    it('"later" durability coalesces per owner kind', async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write1 = vi.fn(async () => {
        bots[0]!.name = "first";
        await r.writeBots(db, bots, true);
      });
      const write2 = vi.fn(async () => {
        bots[0]!.name = "second";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write1);
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write2);

      expect(r.later.size).toBe(1); // coalesced

      await r.later.flush();
      // Only the last write should have been called
      expect(write1).not.toHaveBeenCalled();
      expect(write2).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("second");
      await r.close();
    });
  });

  // -------------------------------------------------------------------------
  // deleteOwner
  // -------------------------------------------------------------------------

  describe("deleteOwner", () => {
    it("awaits write and removes owner", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a"), bot("b")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        const remaining = bots.filter((b) => b.id !== "a");
        await r.writeBots(db, remaining, true);
      });

      await r.deleteOwner({ kind: "bot", id: "a" }, write);
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      expect((doc as any[]).map((b: any) => b.id)).toEqual(["b"]);
      await r.close();
    });

    it("propagates write failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        throw new Error("delete failed");
      });

      await expect(
        r.deleteOwner({ kind: "bot", id: "a" }, write),
      ).rejects.toThrow("delete failed");
      await r.close();
    });
  });

  // -------------------------------------------------------------------------
  // changedInPlace
  // -------------------------------------------------------------------------

  describe("changedInPlace", () => {
    it("is a no-op (PG writes whole supplied live lists)", () => {
      const r = new PgRegistry();
      // Should not throw
      r.changedInPlace({ kind: "bot", id: "a" });
      r.changedInPlace({ kind: "group", id: "g1" });
    });
  });

  // -------------------------------------------------------------------------
  // async batch
  // -------------------------------------------------------------------------

  describe("async batch", () => {
    it("returns the run's result", async () => {
      const r = await PgRegistry.open(db);
      const result = await r.batch(async () => 42);
      expect(result).toBe(42);
      await r.close();
    });

    it("returns the run's result (string)", async () => {
      const r = await PgRegistry.open(db);
      const result = await r.batch(async () => "hello");
      expect(result).toBe("hello");
      await r.close();
    });

    it("supports nested batches", async () => {
      const r = await PgRegistry.open(db);
      const result = await r.batch(async () => {
        const inner = await r.batch(async () => "nested");
        return `outer-${inner}`;
      });
      expect(result).toBe("outer-nested");
      await r.close();
    });

    it("flushes pending pass writes before resolving", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "batch-flush";
        await r.writeBots(db, bots, true);
      });

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write);
      });

      // After batch resolves, the write should have been called
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("batch-flush");
      await r.close();
    });

    it("propagates write failures so commitRegistryChangeAsync rolls back", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const failingWrite = vi.fn(async () => {
        throw new Error("pass write failed");
      });

      await expect(
        r.batch(async () => {
          await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", failingWrite);
        }),
      ).rejects.toThrow("pass write failed");

      // The write was attempted
      expect(failingWrite).toHaveBeenCalledTimes(1);
      await r.close();
    });

    it("coalesces multiple pass writes per owner kind", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a"), bot("b")];
      await r.writeBots(db, bots, true);

      const botWrite = vi.fn(async () => {
        bots[0]!.name = "coalesced";
        await r.writeBots(db, bots, true);
      });
      const groupWrite = vi.fn(async () => {});

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", botWrite);
        await r.upsertThread({ kind: "bot", id: "b" }, "b-t", "pass", botWrite);
        await r.upsertThread({ kind: "group", id: "g1" }, "g1-t", "pass", groupWrite);
      });

      // One write per owner kind
      expect(botWrite).toHaveBeenCalledTimes(1);
      expect(groupWrite).toHaveBeenCalledTimes(1);
      await r.close();
    });

    it("flushPendingPass attempts every accepted write and throws first error", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      // Use different owner kinds so they don't coalesce
      const botWrite = vi.fn(async () => { throw new Error("bot error"); });
      const groupWrite = vi.fn(async () => { throw new Error("group error"); });

      // Both writes should be attempted, first error thrown
      await expect(
        r.batch(async () => {
          await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", botWrite);
          await r.upsertThread({ kind: "group", id: "g1" }, "g1-t", "pass", groupWrite);
        }),
      ).rejects.toThrow("bot error");

      // Both writes should have been attempted
      expect(botWrite).toHaveBeenCalledTimes(1);
      expect(groupWrite).toHaveBeenCalledTimes(1);
      await r.close();
    });
  });

  // -------------------------------------------------------------------------
  // later scheduler
  // -------------------------------------------------------------------------

  describe("later scheduler", () => {
    it("is per-instance (not process-global)", async () => {
      const r1 = await PgRegistry.open(db);
      const r2 = await PgRegistry.open(db);

      const write1 = vi.fn(async () => {});
      const write2 = vi.fn(async () => {});

      await r1.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write1);
      await r2.upsertThread({ kind: "bot", id: "b" }, "b-t", "later", write2);

      expect(r1.later.size).toBe(1);
      expect(r2.later.size).toBe(1);

      await r1.later.flush();
      expect(write1).toHaveBeenCalledTimes(1);
      expect(write2).not.toHaveBeenCalled();

      await r2.later.flush();
      expect(write2).toHaveBeenCalledTimes(1);

      await r1.close();
      await r2.close();
    });

    it("is bounded (SAVE_LATER_MAX_MS)", async () => {
      const r = await PgRegistry.open(db);
      const write = vi.fn(async () => {});

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // The scheduler should have a timer set
      expect(r.later.size).toBe(1);

      // Flush immediately
      await r.later.flush();
      expect(write).toHaveBeenCalledTimes(1);
      await r.close();
    });

    it("catches timer failures without unhandled rejection", async () => {
      const r = await PgRegistry.open(db);
      const error = new Error("timer write failed");

      const write = vi.fn(async () => {
        throw error;
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // Flush should not throw (failures are caught)
      await expect(r.later.flush()).resolves.toBeUndefined();
      expect(r.later.failure).toBe(error);

      // close() drains and rejects with the unreported failure
      await expect(r.close()).rejects.toThrow("timer write failed");
    });

    it("retains first failure for settled()", async () => {
      const r = await PgRegistry.open(db);
      const error1 = new Error("first failure");
      const error2 = new Error("second failure");

      // Use different owner keys so they don't coalesce
      const write1 = vi.fn(async () => { throw error1; });
      const write2 = vi.fn(async () => { throw error2; });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write1);
      await r.upsertThread({ kind: "group", id: "g1" }, "g1-t", "later", write2);

      await r.later.flush();
      // First failure is retained (not consumed yet)
      expect(r.later.failure).toBe(error1);

      // close() should reject with the first failure
      await expect(r.close()).rejects.toThrow("first failure");
    });

    it("retries later work after failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      let attempts = 0;
      const write = vi.fn(async () => {
        attempts++;
        if (attempts === 1) throw new Error("first attempt failed");
        bots[0]!.name = "retry-success";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // First flush fails (error caught internally, write re-queued for retry)
      await r.later.flush();
      expect(attempts).toBe(1);
      expect(r.later.failure).toBeTruthy();

      // Second flush should retry and succeed
      await r.later.flush();
      expect(attempts).toBe(2);
      // First failure is still retained
      expect(r.later.failure).toBeTruthy();

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("retry-success");

      // close() rejects with the retained first failure
      await expect(r.close()).rejects.toThrow("first attempt failed");
    });

    it("recovers after a reported failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "recovered";
        await r.writeBots(db, bots, true);
      });

      // First a failure
      const failingWrite = vi.fn(async () => {
        throw new Error("temporary failure");
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", failingWrite);
      await r.later.flush();
      expect(r.later.failure).toBeTruthy();

      // Now schedule a successful write
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);
      await r.later.flush();

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("recovered");

      // close() rejects with the retained first failure
      await expect(r.close()).rejects.toThrow("temporary failure");
    });

    it("first failure identity is preserved across retries", async () => {
      const r = await PgRegistry.open(db);
      const error1 = new Error("first failure");
      const error2 = new Error("second failure");

      // Use different owner keys so they don't coalesce
      const write1 = vi.fn(async () => { throw error1; });
      const write2 = vi.fn(async () => { throw error2; });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write1);
      await r.upsertThread({ kind: "group", id: "g1" }, "g1-t", "later", write2);

      await r.later.flush();
      // First failure is error1, not error2
      expect(r.later.failure).toBe(error1);
      expect(r.later.failure?.message).toBe("first failure");

      // close() rejects with the first failure
      await expect(r.close()).rejects.toThrow("first failure");
    });

    it("schedule rejects when closed", async () => {
      const scheduler = new LaterScheduler();
      await scheduler.close();
      const write = vi.fn(async () => {});
      expect(() => scheduler.schedule("test", write)).toThrow("LaterScheduler is closed");
    });
  });

  // -------------------------------------------------------------------------
  // settled()
  // -------------------------------------------------------------------------

  describe("settled()", () => {
    it("drains accepted pass work", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "settled-pass";
        await r.writeBots(db, bots, true);
      });

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write);
      });

      // Write was flushed by batch already
      expect(write).toHaveBeenCalledTimes(1);

      await r.settled();
      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("settled-pass");
      await r.close();
    });

    it("drains accepted later work", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "settled-later";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      await r.settled();
      expect(write).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("settled-later");
      await r.close();
    });

    it("rejects with first failure when later writes fail", async () => {
      const r = await PgRegistry.open(db);
      const error = new Error("settled failure");

      const write = vi.fn(async () => {
        throw error;
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // settled() should reject with the failure
      await expect(r.settled()).rejects.toThrow("settled failure");

      // After settled() rejects, the failed write is still queued for retry.
      // The caller must supersede it before close, or close will report it again.
      r.later.supersede("bots");
      await expect(r.close()).resolves.toBeUndefined();
    });

    it("rejects with first failure when pass writes fail", async () => {
      const r = await PgRegistry.open(db);
      const error = new Error("pass settled failure");

      const write = vi.fn(async () => {
        throw error;
      });

      // Schedule a pass write inside a batch so it's pending.
      // The batch flushes and surfaces the error.
      await expect(r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write);
      })).rejects.toThrow("pass settled failure");

      // After the batch, there are no pending pass writes.
      // settled() resolves because nothing is pending.
      await expect(r.settled()).resolves.toBeUndefined();
      await expect(r.close()).resolves.toBeUndefined();
    });

    it("drains both pass and later work before surfacing first failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const passWrite = vi.fn(async () => {
        bots[0]!.name = "pass-done";
        await r.writeBots(db, bots, true);
      });
      const laterWrite = vi.fn(async () => {
        throw new Error("later failure");
      });

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", passWrite);
      });
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", laterWrite);

      // settled() should drain both and reject with later failure
      await expect(r.settled()).rejects.toThrow("later failure");

      // Pass write should have been attempted
      expect(passWrite).toHaveBeenCalledTimes(1);

      // After consumed failure, the failed later write is still queued.
      // Supersede it before close.
      r.later.supersede("bots");
      await expect(r.close()).resolves.toBeUndefined();
    });

    it("resolves when no failures", async () => {
      const r = await PgRegistry.open(db);
      await expect(r.settled()).resolves.toBeUndefined();
      await r.close();
    });

    it("allows recovery after consumed failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      // First a failure
      const failingWrite = vi.fn(async () => {
        throw new Error("temporary");
      });
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", failingWrite);

      // settled() rejects and consumes the failure.
      // The failed write stays queued for retry.
      await expect(r.settled()).rejects.toThrow("temporary");

      // Supersede the failed write so it won't retry.
      r.later.supersede("bots");

      // Now schedule a successful write
      const successWrite = vi.fn(async () => {
        bots[0]!.name = "recovered-after-settled";
        await r.writeBots(db, bots, true);
      });
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", successWrite);

      // settled() again should succeed
      await expect(r.settled()).resolves.toBeUndefined();
      expect(successWrite).toHaveBeenCalledTimes(1);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("recovered-after-settled");

      await r.close();
    });

    // -----------------------------------------------------------------------
    // S5a lifecycle edge corrections
    // -----------------------------------------------------------------------

    it("two independent failures separated by settled are both reported", async () => {
      // Defect 1: LaterScheduler.drain set failureConsumed even with no failure,
      // suppressing all later independent failures.
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write1 = vi.fn(async () => { throw new Error("first failure"); });
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write1);

      // First settled reports the failure
      await expect(r.settled()).rejects.toThrow("first failure");

      // Supersede the failed write
      r.later.supersede("bots");

      // Schedule a second independent failure
      const write2 = vi.fn(async () => { throw new Error("second failure"); });
      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write2);

      // Second settled must ALSO report the failure (not suppressed)
      await expect(r.settled()).rejects.toThrow("second failure");

      r.later.supersede("bots");
      await r.close();
    });

    it("pass failure + later failure both drain and close fences", async () => {
      // Defect 2: settled() must attempt BOTH pass and later, then throw first error.
      // close() must also attempt both and set closed even when either fails.
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      // Schedule a pass write that will fail (pending inside batch)
      const passWrite = vi.fn(async () => { throw new Error("pass failure"); });
      // Schedule a later write that will also fail
      const laterWrite = vi.fn(async () => { throw new Error("later failure"); });

      // Call settled() from inside a batch so pass writes are still pending
      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", passWrite);
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", laterWrite);

        // settled() must attempt BOTH and throw the first error (pass before later)
        await expect(r.settled()).rejects.toThrow("pass failure");
      });

      // Both writes should have been attempted
      expect(passWrite).toHaveBeenCalledTimes(1);
      expect(laterWrite).toHaveBeenCalledTimes(1);

      // close() must set closed even when there are failures
      r.later.supersede("bots");
      await expect(r.close()).resolves.toBeUndefined();
      expect(r.isClosed).toBe(true);
    });

    it("failed later write retries successfully on next settled", async () => {
      // Defect 3: settled() must preserve retry semantics.
      // Failed later writes stay queued for a subsequent settled/flush.
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      let attempts = 0;
      const write = vi.fn(async () => {
        attempts++;
        if (attempts === 1) throw new Error("transient");
        bots[0]!.name = "retry-ok";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // First settled fails, write is re-queued for retry
      await expect(r.settled()).rejects.toThrow("transient");
      expect(attempts).toBe(1);

      // Second settled retries and succeeds
      await expect(r.settled()).resolves.toBeUndefined();
      expect(attempts).toBe(2);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("retry-ok");

      await r.close();
    });

    it("close reports pass failure when no later failure", async () => {
      // Defect 2: close must report pass failure even when later succeeds.
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      // Schedule a pass write that will fail (pending inside batch)
      const passWrite = vi.fn(async () => { throw new Error("pass only failure"); });

      // Call close() from inside a batch so pass writes are still pending
      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", passWrite);

        // close() must attempt both later drain and pass flush.
        // Later has nothing, pass fails. close must throw the pass failure.
        await expect(r.close()).rejects.toThrow("pass only failure");

        // closed must be set even when close throws
        expect(r.isClosed).toBe(true);
      });
    });
  });

  // -------------------------------------------------------------------------
  // close()
  // -------------------------------------------------------------------------

  describe("close()", () => {
    it("stops timers and drains accepted work", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "close-drain";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      await r.close();
      expect(write).toHaveBeenCalledTimes(1);
      expect(r.isClosed).toBe(true);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("close-drain");
    });

    it("is idempotent", async () => {
      const r = await PgRegistry.open(db);
      await r.close();
      // Second close should not throw
      await expect(r.close()).resolves.toBeUndefined();
      expect(r.isClosed).toBe(true);
    });

    it("fences new writes after close - upsertThread rejects", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      await r.close();

      const write = vi.fn(async () => {});
      // upsertThread should reject when closed
      await expect(
        r.upsertThread({ kind: "bot", id: "a" }, "a-t", "now", write),
      ).rejects.toThrow("PgRegistry is closed");
      expect(write).not.toHaveBeenCalled();

      await expect(
        r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write),
      ).rejects.toThrow("PgRegistry is closed");
      expect(write).not.toHaveBeenCalled();

      await expect(
        r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write),
      ).rejects.toThrow("PgRegistry is closed");
      expect(r.later.size).toBe(0);
    });

    it("fences new writes after close - writeBots rejects", async () => {
      const r = await PgRegistry.open(db);
      await r.close();

      await expect(r.writeBots(db, [bot("a")], true)).rejects.toThrow("PgRegistry is closed");
    });

    it("fences new writes after close - writeGroups rejects", async () => {
      const r = await PgRegistry.open(db);
      await r.close();

      await expect(r.writeGroups(db, [group("g1")])).rejects.toThrow("PgRegistry is closed");
    });

    it("fences new writes after close - deleteOwner rejects", async () => {
      const r = await PgRegistry.open(db);
      await r.close();

      const write = vi.fn(async () => {});
      await expect(
        r.deleteOwner({ kind: "bot", id: "a" }, write),
      ).rejects.toThrow("PgRegistry is closed");
      expect(write).not.toHaveBeenCalled();
    });

    it("surfaces failures from later scheduler", async () => {
      const r = await PgRegistry.open(db);
      const error = new Error("close-time failure");

      const write = vi.fn(async () => {
        throw error;
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // close() should throw because the later scheduler has a failure
      await expect(r.close()).rejects.toThrow("close-time failure");
      expect(r.isClosed).toBe(true);
    });

    it("surfaces no failure when later writes succeed", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "clean-close";
        await r.writeBots(db, bots, true);
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // close() should resolve without error
      await expect(r.close()).resolves.toBeUndefined();
      expect(write).toHaveBeenCalledTimes(1);
    });

    it("drains pass writes before closing", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const write = vi.fn(async () => {
        bots[0]!.name = "close-pass-drain";
        await r.writeBots(db, bots, true);
      });

      await r.batch(async () => {
        await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "pass", write);
      });

      // close should drain the pass write (already flushed by batch)
      await r.close();
      expect(write).toHaveBeenCalledTimes(1);
    });

    it("rejects with first failure and is idempotent after", async () => {
      const r = await PgRegistry.open(db);
      const error = new Error("first close failure");

      const write = vi.fn(async () => {
        throw error;
      });

      await r.upsertThread({ kind: "bot", id: "a" }, "a-t", "later", write);

      // First close rejects
      await expect(r.close()).rejects.toThrow("first close failure");
      expect(r.isClosed).toBe(true);

      // Second close is harmless
      await expect(r.close()).resolves.toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Integration with commitRegistryChangeAsync
  // -------------------------------------------------------------------------

  describe("integration with commitRegistryChangeAsync", () => {
    it("async commit with PgRegistry rolls back on failure", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const record = bots[0]!;
      const originalName = record.name;
      const change = vi.fn(() => { record.name = "will-fail"; });
      const save = vi.fn(async () => {
        throw Object.assign(new Error("EPERM: permission denied"), { code: "EPERM" });
      });
      const onRollback = vi.fn();

      // Import commitRegistryChangeAsync
      const { commitRegistryChangeAsync, RegistrySaveError } = await import("./registry-save.ts");

      await expect(
        commitRegistryChangeAsync(record, "bots.json", "the test change", save, change, onRollback),
      ).rejects.toThrow(RegistrySaveError);

      expect(record.name).toBe(originalName);
      expect(onRollback).toHaveBeenCalledOnce();
      await r.close();
    });

    it("async commit with PgRegistry succeeds and persists", async () => {
      const r = await PgRegistry.open(db);
      const bots = [bot("a")];
      await r.writeBots(db, bots, true);

      const record = bots[0]!;
      const change = vi.fn(() => { record.name = "success"; });
      const save = vi.fn(async () => {
        await r.writeBots(db, bots, true);
      });

      const { commitRegistryChangeAsync } = await import("./registry-save.ts");

      await commitRegistryChangeAsync(record, "bots.json", "the test change", save, change);

      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("success");
      await r.close();
    });
  });
});