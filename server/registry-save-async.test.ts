import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openControlPlaneDb, type ControlPlaneDb } from "./control-plane-db.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { commitRegistryChangeAsync, RegistrySaveError } from "./registry-save.ts";
import { PgRegistry } from "./registry-store-pg.ts";
import type { BotRecord } from "./store.ts";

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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("commitRegistryChangeAsync", () => {
  let db: ControlPlaneDb;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it("awaits save before resolving, and mutation is not visible before durability", async () => {
    const r = await PgRegistry.open(db);
    const bots = [bot("a")];
    await r.writeBots(db, bots, true);

    const record = bots[0]!;
    const change = vi.fn(() => { record.name = "changed"; });
    const save = vi.fn(async () => {
      // At this point the change has been applied to memory
      expect(record.name).toBe("changed");
      // But PG should still hold the old value
      const doc = await db.getDocument("bots");
      const loaded = (doc as any[]).find((b: any) => b.id === "a");
      expect(loaded?.name).toBe("a");
      // Now write
      await r.writeBots(db, bots, true);
    });

    await commitRegistryChangeAsync(record, "bots.json", "the test change", save, change);

    // After success, PG should have the new value
    const doc = await db.getDocument("bots");
    const loaded = (doc as any[]).find((b: any) => b.id === "a");
    expect(loaded?.name).toBe("changed");
  });

  it("rolls back on rejection and throws RegistrySaveError", async () => {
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

    await expect(
      commitRegistryChangeAsync(record, "bots.json", "the test change", save, change, onRollback),
    ).rejects.toThrow(RegistrySaveError);

    // Record should be restored
    expect(record.name).toBe(originalName);
    expect(onRollback).toHaveBeenCalledOnce();

    // PG should still hold the old value
    const doc = await db.getDocument("bots");
    const loaded = (doc as any[]).find((b: any) => b.id === "a");
    expect(loaded?.name).toBe("a");
  });

  it("rolls back tasks array correctly on rejection", async () => {
    const r = await PgRegistry.open(db);
    const bots = [bot("a", { tasks: [
      { threadId: "a-t", title: "Original", createdAt: 100, updatedAt: 100, resumeCursors: {} },
      { threadId: "a-t2", title: "Second", createdAt: 101, updatedAt: 101, resumeCursors: {} },
    ] })];
    await r.writeBots(db, bots, true);

    const record = bots[0]!;
    const originalTasks = structuredClone(record.tasks);
    const change = vi.fn(() => {
      record.tasks = [{ threadId: "a-t", title: "New", createdAt: 200, updatedAt: 200, resumeCursors: {} }];
    });
    const save = vi.fn(async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });

    await expect(
      commitRegistryChangeAsync(record, "bots.json", "the task change", save, change),
    ).rejects.toThrow(RegistrySaveError);

    expect(record.tasks).toEqual(originalTasks);
  });

  it("preserves onRollback callback on rejection", async () => {
    const r = await PgRegistry.open(db);
    const bots = [bot("a")];
    await r.writeBots(db, bots, true);

    const record = bots[0]!;
    const change = vi.fn(() => { record.name = "will-fail"; });
    const save = vi.fn(async () => {
      throw new Error("write failed");
    });
    const onRollback = vi.fn();

    await expect(
      commitRegistryChangeAsync(record, "bots.json", "the test", save, change, onRollback),
    ).rejects.toThrow(RegistrySaveError);

    expect(onRollback).toHaveBeenCalledOnce();
  });

  it("wraps error in RegistrySaveError with correct message", async () => {
    const r = await PgRegistry.open(db);
    const bots = [bot("a")];
    await r.writeBots(db, bots, true);

    const record = bots[0]!;
    const change = vi.fn(() => { record.name = "will-fail"; });
    const save = vi.fn(async () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    });

    let error: unknown;
    try {
      await commitRegistryChangeAsync(record, "bots.json", "the test change", save, change);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(RegistrySaveError);
    expect((error as RegistrySaveError).message).toBe(
      "Couldn't save the test change: another program is holding OpenMausBot's bots.json, or its folder is read-only.",
    );
  });

  it("does not call onRollback on success", async () => {
    const r = await PgRegistry.open(db);
    const bots = [bot("a")];
    await r.writeBots(db, bots, true);

    const record = bots[0]!;
    const change = vi.fn(() => { record.name = "success"; });
    const save = vi.fn(async () => {
      await r.writeBots(db, bots, true);
    });
    const onRollback = vi.fn();

    await commitRegistryChangeAsync(record, "bots.json", "the test change", save, change, onRollback);
    expect(onRollback).not.toHaveBeenCalled();
  });
});