import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openControlPlaneDb, type ControlPlaneDb } from "./control-plane-db.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-config-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function createTestDb(): Promise<ControlPlaneDb> {
  const client = createPgMem();
  const db = await openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    { connect: async () => client },
  );
  return db;
}

describe("config-store", () => {
  describe("configBackend", () => {
    it('returns "file" before any init', async () => {
      const { configBackend, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();
      expect(configBackend()).toBe("file");
    });
  });

  describe("initConfigStore", () => {
    it("accepts an absent document row and starts with an empty cache", async () => {
      const db = await createTestDb();
      const { initConfigStore, configBackend, readStoredDocument, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await initConfigStore(db);
      expect(configBackend()).toBe("postgres");

      const doc = readStoredDocument(() => { throw new Error("should not call file fallback"); });
      expect(doc).toEqual({});
    });

    it("loads a valid stored document into the cache", async () => {
      const db = await createTestDb();
      const { initConfigStore, readStoredDocument, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await db.putDocument("config", { language: "en", features: { browser: true } });

      await initConfigStore(db);

      const doc = readStoredDocument(() => { throw new Error("should not call file fallback"); });
      expect(doc).toHaveProperty("language", "en");
      expect((doc as any).features).toEqual({ browser: true });
    });

    it("rejects a malformed stored document", async () => {
      const db = await createTestDb();
      const { initConfigStore, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await db.putDocument("config", { instances: { claude: { driver: 42 } } });

      await expect(initConfigStore(db)).rejects.toThrow(
        "config-store: the stored config document is invalid",
      );
    });

    it("rejects when the database read fails", async () => {
      const db = await createTestDb();
      const { initConfigStore, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await db.close();

      await expect(initConfigStore(db)).rejects.toThrow(
        "config-store: failed to read the config document",
      );
    });
  });

  describe("readStoredDocument", () => {
    it("delegates to the file fallback in file mode", async () => {
      const { readStoredDocument, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      const fallback = vi.fn(() => ({ language: "de" }));
      const doc = readStoredDocument(fallback);
      expect(doc).toEqual({ language: "de" });
      expect(fallback).toHaveBeenCalledOnce();
    });

    it("returns a defensive copy in postgres mode", async () => {
      const db = await createTestDb();
      const { initConfigStore, readStoredDocument, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await db.putDocument("config", { language: "en" });
      await initConfigStore(db);

      const doc = readStoredDocument(() => { throw new Error("should not call file fallback"); });
      (doc as any).language = "fr";

      const doc2 = readStoredDocument(() => { throw new Error("should not call file fallback"); });
      expect(doc2).toHaveProperty("language", "en");
    });
  });

  describe("assertDurableSaveAvailable", () => {
    it("is a no-op in file mode", async () => {
      const { assertDurableSaveAvailable, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();
      expect(() => assertDurableSaveAvailable()).not.toThrow();
    });

    it("throws in postgres mode", async () => {
      const db = await createTestDb();
      const { initConfigStore, assertDurableSaveAvailable, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();

      await initConfigStore(db);

      expect(() => assertDurableSaveAvailable()).toThrow(
        "Use saveConfigDurable instead of saveConfig",
      );
    });
  });
});

describe("config-store integration with config.ts", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = tempDir();
    process.env.OMB_DATA_DIR = dataDir;
  });

  afterEach(() => {
    delete process.env.OMB_DATA_DIR;
  });

  it("saveConfig throws in postgres mode (assertDurableSaveAvailable)", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    expect(() => config.saveConfig({ language: "de" })).toThrow(
      "Use saveConfigDurable instead of saveConfig",
    );
  });

  it("loadConfig reads PG config, not file, when PG is active", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    await db.putDocument("config", { language: "fr", computerName: "pg-box" });

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    const loaded = config.loadConfig();
    expect(loaded.language).toBe("fr");
    expect(loaded.computerName).toBe("pg-box");
  });

  it("saveConfigDurable updates PG and loadConfig, preserves existing fields", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    await db.putDocument("config", { language: "fr", computerName: "pg-box" });

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    await config.saveConfigDurable({ language: "de" });

    const stored = await db.getDocument("config");
    expect(stored).toHaveProperty("language", "de");
    expect(stored).toHaveProperty("computerName", "pg-box");

    const loaded = config.loadConfig();
    expect(loaded.language).toBe("de");
    expect(loaded.computerName).toBe("pg-box");
  });

  it("saveConfigDurable ignores file content when PG is active", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en", profile: { name: "FileProfile" } }));

    await db.putDocument("config", { language: "fr", profile: { name: "PGProfile" } });

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    await config.saveConfigDurable({ computerName: "test-box" });

    const stored = await db.getDocument("config");
    expect(stored).toHaveProperty("language", "fr");
    expect(stored).toHaveProperty("profile.name", "PGProfile");
    expect(stored).toHaveProperty("computerName", "test-box");

    const fileContent = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    expect(fileContent.language).toBe("en");
  });

  it("env overlay is effective on reads but never persisted", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    await db.putDocument("config", { language: "fr" });

    process.env.XAI_API_KEY = "env-key-value";

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    const loaded = config.loadConfig();
    expect(loaded.language).toBe("fr");
    expect(loaded.xai?.key).toBe("env-key-value");

    await config.saveConfigDurable({ language: "de" });

    const stored = await db.getDocument("config");
    expect(stored).not.toHaveProperty("xai");

    delete process.env.XAI_API_KEY;
  });

  it("failed write leaves cache and listeners unchanged", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    await db.putDocument("config", { language: "fr" });

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    const listener = vi.fn();
    config.onConfigSaved(listener);

    await db.close();

    await expect(config.saveConfigDurable({ language: "de" })).rejects.toThrow();

    const loaded = config.loadConfig();
    expect(loaded.language).toBe("fr");
    expect(listener).not.toHaveBeenCalled();
  });

  it("concurrent disjoint saves preserve both patches", async () => {
    const db = await createTestDb();

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    await db.putDocument("config", { language: "fr" });

    vi.resetModules();
    const config = await import("./config.ts");
    const cs = await import("./config-store.ts");
    cs.resetConfigStore();
    await cs.initConfigStore(db);

    await Promise.all([
      config.saveConfigDurable({ computerName: "alpha" }),
      config.saveConfigDurable({ language: "de" }),
    ]);

    const stored = await db.getDocument("config");
    expect(stored).toHaveProperty("language", "de");
    expect(stored).toHaveProperty("computerName", "alpha");
  });

  it("file mode saveConfig still writes atomically and fires listeners", async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    const cs = await import("./config-store.ts");
    cs.resetConfigStore();

    vi.resetModules();
    const config = await import("./config.ts");

    const listener = vi.fn();
    const unsubscribe = config.onConfigSaved(listener);

    config.saveConfig({ language: "de" });

    const fileContent = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    expect(fileContent.language).toBe("de");

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]![0]).toHaveProperty("language", "en");
    expect(listener.mock.calls[0]![1]).toHaveProperty("language", "de");

    unsubscribe();
  });

  it("file mode saveConfig listener order is preserved", async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

    const cs = await import("./config-store.ts");
    cs.resetConfigStore();

    vi.resetModules();
    const config = await import("./config.ts");

    const order: number[] = [];
    const unsub1 = config.onConfigSaved(() => { order.push(1); });
    const unsub2 = config.onConfigSaved(() => { order.push(2); });

    config.saveConfig({ language: "de" });

    expect(order).toEqual([1, 2]);

    unsub1();
    unsub2();
  });

  it("file mode saveConfig with a missing config file creates one", async () => {
    mkdirSync(dataDir, { recursive: true });

    const cs = await import("./config-store.ts");
    cs.resetConfigStore();

    vi.resetModules();
    const config = await import("./config.ts");

    config.saveConfig({ language: "ja" });

    const fileContent = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    expect(fileContent.language).toBe("ja");
  });
});

describe("config-store lifecycle mechanics", () => {
  describe("fenceConfigSaves", () => {
    it("rejects new PG merges after fence", async () => {
      const db = await createTestDb();
      const { initConfigStore, writeMergedDocument, fenceConfigSaves, drainConfigSaves, resetConfigStore } =
        await import("./config-store.ts");
      resetConfigStore();
      await initConfigStore(db);

      fenceConfigSaves();
      await drainConfigSaves();

      const fileWriter = vi.fn();
      await expect(
        writeMergedDocument((c) => ({ ...c, x: 1 }), fileWriter),
      ).rejects.toThrow("configuration store is closed");
      expect(fileWriter).not.toHaveBeenCalled();
    });

    it("is a no-op in file mode", async () => {
      const { fenceConfigSaves, writeMergedDocument, resetConfigStore } =
        await import("./config-store.ts");
      resetConfigStore();

      fenceConfigSaves();

      const fileWriter = vi.fn();
      // In file mode, writeMergedDocument calls fileWriter
      const result = await writeMergedDocument((c) => ({ ...c, x: 1 }), fileWriter);
      expect(fileWriter).toHaveBeenCalledOnce();
      expect(result).toEqual({});
    });
  });

  describe("drainConfigSaves", () => {
    it("resolves immediately when no merges are in flight", async () => {
      const db = await createTestDb();
      const { initConfigStore, fenceConfigSaves, drainConfigSaves, resetConfigStore } =
        await import("./config-store.ts");
      resetConfigStore();
      await initConfigStore(db);

      fenceConfigSaves();
      await expect(drainConfigSaves()).resolves.toBeUndefined();
    });

    it("resolves immediately in file mode", async () => {
      const { drainConfigSaves, resetConfigStore } = await import("./config-store.ts");
      resetConfigStore();
      await expect(drainConfigSaves()).resolves.toBeUndefined();
    });

    it("waits for in-flight merges to complete", async () => {
      const db = await createTestDb();
      const { initConfigStore, writeMergedDocument, fenceConfigSaves, drainConfigSaves, resetConfigStore } =
        await import("./config-store.ts");
      resetConfigStore();
      await initConfigStore(db);

      // Start a slow merge
      let putResolve!: () => void;
      const putStarted = new Promise<void>((resolve) => { putResolve = resolve; });

      const origPut = db.putDocument.bind(db);
      vi.spyOn(db, "putDocument").mockImplementation(async (name, doc) => {
        putResolve();
        await new Promise<void>((r) => setTimeout(r, 50));
        return origPut(name, doc);
      });

      const mergePromise = writeMergedDocument(
        (c) => ({ ...c, test: true }),
        () => {},
      );

      await putStarted;

      // Now fence and drain — should wait for the merge
      fenceConfigSaves();
      await drainConfigSaves();

      await mergePromise;

      // After drain, the merge should have completed
      const doc = await db.getDocument("config");
      expect(doc).toHaveProperty("test", true);
    });
  });

  describe("resetConfigStore clears lifecycle state", () => {
    it("clears fence and drain state", async () => {
      const db = await createTestDb();
      const {
        initConfigStore, writeMergedDocument, fenceConfigSaves, drainConfigSaves, resetConfigStore,
      } = await import("./config-store.ts");
      resetConfigStore();
      await initConfigStore(db);

      fenceConfigSaves();
      await drainConfigSaves();

      // After fence, writes are rejected
      await expect(
        writeMergedDocument((c) => ({ ...c, x: 1 }), () => {}),
      ).rejects.toThrow("configuration store is closed");

      // Reset clears the fence
      resetConfigStore();
      await initConfigStore(db);

      // Now writes work again
      const result = await writeMergedDocument(
        (c) => ({ ...c, x: 1 }),
        () => {},
      );
      expect(result).toHaveProperty("x", 1);
    });
  });
});

  describe("pre-fence queued merge completes after fence", () => {
    it("a merge queued on the lock before fenceConfigSaves completes, not rejects", async () => {
      const { initConfigStore, writeMergedDocument, fenceConfigSaves, drainConfigSaves, resetConfigStore } = await import("./config-store.ts");
      const raw = await createTestDb();
      const order: string[] = [];
      const db = {
        ...raw,
        putDocument: (name: string, doc: unknown) =>
          new Promise((resolve) => setTimeout(() => resolve(raw.putDocument(name, doc)), 50)),
      } as typeof raw;
      await initConfigStore(db);

      // Hold the lock with a slow merge.
      const slow = writeMergedDocument((current) => {
        order.push("slow");
        return { ...current, a: 1 };
      }, () => { throw new Error("no file writer"); });
      // Queue a second merge behind the lock.
      const queued = writeMergedDocument((current) => {
        order.push("queued");
        return { ...current, b: 2 };
      }, () => { throw new Error("no file writer"); });

      fenceConfigSaves();
      const drained = drainConfigSaves().then(() => order.push("drained"));

      await Promise.all([slow, queued, drained]);
      expect(order).toEqual(["slow", "queued", "drained"]);
      const stored = await raw.getDocument("config");
      expect(stored).toMatchObject({ a: 1, b: 2 });
      resetConfigStore();
    });
  });
