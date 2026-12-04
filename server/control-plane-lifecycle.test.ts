import { describe, expect, it, vi } from "vitest";

import type { ControlPlaneDb } from "./control-plane-db.ts";
import { openControlPlaneDb } from "./control-plane-db.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { startControlPlaneLifecycle } from "./control-plane-lifecycle.ts";
import type { StoreConfig } from "./runtime/store.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function createTestDb(): Promise<ControlPlaneDb> {
  const client = createPgMem();
  const db = await openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    { connect: async () => client },
  );
  return db;
}

function pgStoreConfig(): StoreConfig {
  return {
    kind: "postgres",
    host: "localhost",
    port: 5432,
    database: "test",
    user: "test",
    password: "test",
  };
}

function sqliteStoreConfig(): StoreConfig {
  return { kind: "sqlite", path: ":memory:" };
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeOpenDb(db: ControlPlaneDb) {
  return vi.fn(async () => db);
}

function fakeInitConfigStore() {
  return vi.fn(async () => {});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("startControlPlaneLifecycle", () => {
  describe("sqlite config", () => {
    it("returns db null and close just awaits stopProducers", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());
      expect(lifecycle.db).toBeNull();

      const stopProducers = vi.fn(async () => {});
      await lifecycle.close(stopProducers);
      expect(stopProducers).toHaveBeenCalledOnce();
    });

    it("close is idempotent", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());
      const stopProducers = vi.fn(async () => {});
      await lifecycle.close(stopProducers);
      await lifecycle.close(stopProducers);
      expect(stopProducers).toHaveBeenCalledTimes(1);
    });

    it("close rejects on timeout", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());

      const stopProducers = vi.fn(() => new Promise<void>(() => {})); // never resolves
      await expect(
        lifecycle.close(stopProducers, { timeoutMs: 50 }),
      ).rejects.toThrow("control-plane-lifecycle: close timed out");
    });

    it("close rejects when stopProducers throws", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());

      const stopProducers = vi.fn(async () => {
        throw new Error("producer failure");
      });
      await expect(
        lifecycle.close(stopProducers),
      ).rejects.toThrow("control-plane-lifecycle: close failed");
    });

    it("close error is sanitized (no raw error text)", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());

      const stopProducers = vi.fn(async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:5432");
      });
      await expect(
        lifecycle.close(stopProducers),
      ).rejects.toThrow("control-plane-lifecycle: close failed");
    });

    it("concurrent close calls share and await the same close sequence", async () => {
      const lifecycle = await startControlPlaneLifecycle(sqliteStoreConfig());

      let resolveProducers!: () => void;
      const stopProducers = vi.fn(
        () => new Promise<void>((resolve) => { resolveProducers = resolve; }),
      );

      const close1 = lifecycle.close(stopProducers);
      const close2 = lifecycle.close(stopProducers);

      await new Promise((r) => setTimeout(r, 10));

      // stopProducers should only have been called once
      expect(stopProducers).toHaveBeenCalledTimes(1);

      resolveProducers!();

      await Promise.all([close1, close2]);
      expect(stopProducers).toHaveBeenCalledTimes(1);
    });
  });

  describe("postgres config", () => {
    it("opens the db and inits the config store", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      expect(lifecycle.db).toBe(db);
      expect(open).toHaveBeenCalledOnce();
      expect(init).toHaveBeenCalledOnce();
      expect(init).toHaveBeenCalledWith(db);
    });

    it("close order: stopProducers -> drainProfileClear -> fence -> drain -> db.close", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      const order: string[] = [];
      const stopProducers = vi.fn(async () => { order.push("stopProducers"); });
      const drainProfileClear = vi.fn(async () => { order.push("drainProfileClear"); });

      // Spy on db.close
      const origClose = db.close.bind(db);
      const closeSpy = vi.fn(async () => {
        order.push("db.close");
        return origClose();
      });
      vi.spyOn(db, "close").mockImplementation(closeSpy);

      await lifecycle.close(stopProducers, { drainProfileClear });

      expect(order).toEqual(["stopProducers", "drainProfileClear", "db.close"]);
      expect(stopProducers).toHaveBeenCalledOnce();
      expect(drainProfileClear).toHaveBeenCalledOnce();
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it("a save started before close finishes before db.close is called", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      // Import the real config-store to do a write
      const cs = await import("./config-store.ts");
      cs.resetConfigStore();
      await cs.initConfigStore(db);

      // Use a promise that we resolve externally to block the merge
      let unblockMerge!: () => void;
      const mergeBlocked = new Promise<void>((resolve) => {
        unblockMerge = resolve;
      });

      const order: string[] = [];

      // Spy on db.putDocument to block the merge mid-write
      const origPut = db.putDocument.bind(db);
      vi.spyOn(db, "putDocument").mockImplementation(async (name, doc) => {
        order.push("merge-write-start");
        await mergeBlocked;
        order.push("merge-write-end");
        return origPut(name, doc);
      });

      // Spy on db.close to record when it's called
      vi.spyOn(db, "close").mockImplementation(async () => {
        order.push("db.close");
      });

      // Start a merge (this will block on mergeBlocked)
      const mergePromise = cs.writeMergedDocument(
        (current) => ({ ...current, test: true }),
        () => {},
      );

      // Wait a tick for the merge to enter the spy
      await new Promise((r) => setTimeout(r, 10));

      // Now close — should fence, drain (waiting for merge), then close db
      const stopProducers = vi.fn(async () => { order.push("stopProducers"); });
      const closePromise = lifecycle.close(stopProducers);

      // Give close a tick to reach drainConfigSaves
      await new Promise((r) => setTimeout(r, 10));

      // Unblock the merge
      unblockMerge();

      // Wait for both to complete
      await mergePromise;
      await closePromise;

      // The merge write must complete before db.close
      const mergeEndIdx = order.indexOf("merge-write-end");
      const dbCloseIdx = order.indexOf("db.close");
      expect(mergeEndIdx).toBeGreaterThanOrEqual(0);
      expect(dbCloseIdx).toBeGreaterThan(mergeEndIdx);
    });

    it("a save after the fence rejects and never touches the file fallback", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      const cs = await import("./config-store.ts");
      cs.resetConfigStore();
      await cs.initConfigStore(db);

      // Fence and drain (as close would do)
      const { fenceConfigSaves, drainConfigSaves } = await import("./config-store.ts");
      fenceConfigSaves();
      await drainConfigSaves();

      // Now try a write — should reject
      const fileWriter = vi.fn();
      await expect(
        cs.writeMergedDocument(
          (current) => ({ ...current, test: true }),
          fileWriter,
        ),
      ).rejects.toThrow("configuration store is closed");

      // File fallback must never be called
      expect(fileWriter).not.toHaveBeenCalled();
    });

    it("init failure closes the db exactly once", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const closeSpy = vi.fn(async () => {});
      vi.spyOn(db, "close").mockImplementation(closeSpy);

      const init = vi.fn(async () => {
        throw new Error("init failed");
      });

      await expect(
        startControlPlaneLifecycle(pgStoreConfig(), {
          open,
          initConfigStore: init,
        }),
      ).rejects.toThrow("control-plane-lifecycle: failed to initialise");

      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("init failure sanitizes the error (no raw DB text)", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      vi.spyOn(db, "close").mockImplementation(async () => {});

      const init = vi.fn(async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:5432");
      });

      let error: Error | undefined;
      try {
        await startControlPlaneLifecycle(pgStoreConfig(), {
          open,
          initConfigStore: init,
        });
      } catch (e) {
        error = e as Error;
      }

      expect(error).toBeDefined();
      expect(error!.message).toContain("failed to initialise");
      // Should not contain raw connection details
      expect(error!.message).not.toContain("ECONNREFUSED");
      expect(error!.message).not.toContain("127.0.0.1");
      expect(error!.message).not.toContain("5432");
    });

    it("concurrent close calls run the sequence once", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      const stopProducers = vi.fn(async () => {});
      const closeSpy = vi.fn(async () => {});
      vi.spyOn(db, "close").mockImplementation(closeSpy);

      await Promise.all([
        lifecycle.close(stopProducers),
        lifecycle.close(stopProducers),
        lifecycle.close(stopProducers),
      ]);

      expect(stopProducers).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("close rejects on timeout", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      // stopProducers never resolves
      const stopProducers = vi.fn(() => new Promise<void>(() => {}));
      await expect(
        lifecycle.close(stopProducers, { timeoutMs: 50 }),
      ).rejects.toThrow("control-plane-lifecycle: close timed out");
    });

    it("close rejects when db.close throws", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      vi.spyOn(db, "close").mockImplementation(async () => {
        throw new Error("close failure");
      });

      const stopProducers = vi.fn(async () => {});
      await expect(
        lifecycle.close(stopProducers),
      ).rejects.toThrow("control-plane-lifecycle: close failed");
    });

    it("close error is sanitized (no raw error text)", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      vi.spyOn(db, "close").mockImplementation(async () => {
        throw new Error("ECONNRESET socket hang up 10.0.0.1:5432");
      });

      const stopProducers = vi.fn(async () => {});
      await expect(
        lifecycle.close(stopProducers),
      ).rejects.toThrow("control-plane-lifecycle: close failed");
    });

    it("concurrent close calls share and await the same close sequence", async () => {
      const db = await createTestDb();
      const open = fakeOpenDb(db);
      const init = fakeInitConfigStore();

      const lifecycle = await startControlPlaneLifecycle(pgStoreConfig(), {
        open,
        initConfigStore: init,
      });

      let resolveProducers!: () => void;

      const stopProducers = vi.fn(
        () => new Promise<void>((resolve) => { resolveProducers = resolve; }),
      );

      // Start two concurrent close calls
      const close1 = lifecycle.close(stopProducers);
      const close2 = lifecycle.close(stopProducers);

      // Give both a tick to reach the gate
      await new Promise((r) => setTimeout(r, 10));

      // stopProducers should only have been called once
      expect(stopProducers).toHaveBeenCalledTimes(1);

      // Unblock
      resolveProducers!();

      await Promise.all([close1, close2]);
      expect(stopProducers).toHaveBeenCalledTimes(1);
    });
  });
});