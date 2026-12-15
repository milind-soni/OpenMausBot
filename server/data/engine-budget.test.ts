import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createDataEngine, formatMemoryBytes, parseMemoryBytes, workspaceBudget, type DataEngineOptions } from "./engine.ts";
import { DataFailure, type DataEngine } from "./types.ts";

/** A box above the small line, whatever machine runs the tests. */
vi.mock("../box-memory.ts", async (original) => ({
  ...await original<typeof import("../box-memory.ts")>(),
  boxMemory: () => ({ bytes: 16 * 1024 ** 3, cgroupLimit: null }),
}));

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const root = mkdtempSync(join(tmpdir(), "omb-data-budget-"));
const engines: DataEngine[] = [];

function engine(overrides: Partial<DataEngineOptions> = {}): DataEngine {
  const created = createDataEngine({
    botFolder: (botId) => join(root, "bots", botId),
    dataDir: join(root, "data"),
    env: { ...process.env },
    ...overrides,
  });
  engines.push(created);
  return created;
}

async function failure(promise: Promise<unknown>): Promise<DataFailure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DataFailure) return error;
    throw error;
  }
  throw new Error("expected a DataFailure");
}

const bot = { connection: "bot" as const };

interface FakeCreated { path: string; settings: Record<string, string>; closed: boolean }

/** A binding that records each instance's settings, can hold one statement open, and can fail a close or a create. */
function fakeBinding() {
  const created: FakeCreated[] = [];
  const failClose = new Set<string>();
  const failCreate = new Set<string>();
  const failSetup = new Set<string>();
  const createReports: unknown[] = [];
  let probe: (() => unknown) | undefined;
  let releaseHold: (() => void) | null = null;
  let abandonHold: (() => void) | null = null;
  let startedResolve: (() => void) | null = null;
  const holdStarted = new Promise<void>((resolve) => { startedResolve = resolve; });
  const result = (select: boolean) => ({
    statementType: select ? 1 : 0, rowCount: select ? 1 : 0, columnCount: select ? 1 : 0, chunkCount: select ? 1 : 0,
    columnName: () => "one", columnType: () => ({ toString: () => "INTEGER" }),
    getChunk: () => ({ convertRows: (convert: (value: unknown, type: unknown) => unknown) => [[convert(1, { typeId: 0 })]] }),
  });
  const connection = (path = "") => ({
    async run(sql: string) {
      if (sql.startsWith("CREATE SCHEMA") && [...failSetup].some((id) => path.split(/[\\/]/).includes(id))) throw new Error("setup failed (fake)");
      if (sql === "HOLD") {
        startedResolve?.();
        await new Promise<void>((resolve, reject) => {
          releaseHold = resolve;
          abandonHold = () => reject(new Error("INTERRUPT Error: Interrupted!"));
        });
        releaseHold = null;
        abandonHold = null;
      }
      return result(sql.startsWith("SELECT"));
    },
    runAndReadAll: async () => ({ getRowsJson: () => [] }),
    interrupt() { abandonHold?.(); },
    closeSync() {
      if ([...failClose].some((id) => path.split(/[\\/]/).includes(id))) throw new Error("close failed (fake)");
    },
  });
  const binding = {
    version: () => "fake",
    DuckDBInstance: {
      create: async (path: string, settings: Record<string, string>) => {
        createReports.push(probe?.());
        if ([...failCreate].some((id) => path.split(/[\\/]/).includes(id))) throw new Error("create failed (fake)");
        const record: FakeCreated = { path, settings, closed: false };
        created.push(record);
        return {
          connect: async () => connection(path),
          closeSync() {
            if ([...failClose].some((id) => path.split(/[\\/]/).includes(id))) throw new Error("close failed (fake)");
            record.closed = true;
          },
        };
      },
    },
    StatementType: { SELECT: 1, EXPLAIN: 2 },
    DuckDBTypeId: { BLOB: 99 },
    JsonDuckDBValueConverter: (value: unknown) => value,
  };
  return {
    created, failClose, failCreate, failSetup, createReports, holdStarted,
    binding: binding as unknown as NonNullable<DataEngineOptions["binding"]>,
      setProbe(fn: () => unknown) { probe = fn; },
    release() { releaseHold?.(); },
    forBot(botId: string) { return created.filter((c) => c.path.split(/[\\/]/).includes(botId)); },
  };
}

/** Budget of 1 GiB across 2 instances: an equal share of 512 MiB each. */
function budgetEngine(fake: ReturnType<typeof fakeBinding>, env: NodeJS.ProcessEnv = {}): DataEngine {
  return engine({
    binding: fake.binding,
    env: { ...process.env, OMB_DUCKDB_WORKSPACE_MEMORY_LIMIT: "1GiB", OMB_DUCKDB_MAX_INSTANCES: "2", ...env },
  });
}

afterAll(async () => {
  await Promise.all(engines.map((e) => e.closeAll().catch(() => undefined)));
});

describe("memory text", () => {
  it("parses DuckDB-style sizes to bytes", () => {
    expect(parseMemoryBytes("300MiB")).toBe(300 * MiB);
    expect(parseMemoryBytes("3GB")).toBe(3 * 10 ** 9);
    expect(parseMemoryBytes("512MB")).toBe(512 * 10 ** 6);
    expect(parseMemoryBytes("1GiB")).toBe(GiB);
    expect(parseMemoryBytes("2KiB")).toBe(2048);
    expect(parseMemoryBytes("1024")).toBe(1024);
    expect(parseMemoryBytes(" 1.5GiB ")).toBe(Math.floor(1.5 * GiB));
    expect(parseMemoryBytes("512B")).toBe(512);
  });

  it("rejects sizes that are not a positive size", () => {
    expect(parseMemoryBytes(undefined)).toBeUndefined();
    expect(parseMemoryBytes("")).toBeUndefined();
    expect(parseMemoryBytes("junk")).toBeUndefined();
    expect(parseMemoryBytes("0MiB")).toBeUndefined();
    expect(parseMemoryBytes("-5MiB")).toBeUndefined();
    expect(parseMemoryBytes("10XB")).toBeUndefined();
  });

  it("formats bytes back to a DuckDB size at the largest exact unit", () => {
    expect(formatMemoryBytes(512 * MiB)).toBe("512MiB");
    expect(formatMemoryBytes(GiB)).toBe("1024MiB");
    expect(formatMemoryBytes(1536 * 1024)).toBe("1536KiB");
    expect(formatMemoryBytes(1234)).toBe("1234B");
  });
});

describe("workspace budget defaults", () => {
  it("takes half the container, capped, without shrinking the existing per-instance limit", () => {
    expect(workspaceBudget({}, 16 * GiB)).toEqual({ totalBytes: 4 * GiB, maxInstances: 2, shareBytes: 2 * GiB });
    expect(workspaceBudget({}, 3 * GiB)).toEqual({ totalBytes: Math.floor(3 * GiB / 2), maxInstances: 2, shareBytes: 768 * MiB });
  });

  it("takes a 192 MiB share on a small box, never below a 256 MiB total", () => {
    expect(workspaceBudget({}, 2 * GiB)).toEqual({ totalBytes: GiB, maxInstances: 5, shareBytes: Math.floor(GiB / 5) });
    expect(workspaceBudget({}, 512 * MiB)).toEqual({ totalBytes: 256 * MiB, maxInstances: 1, shareBytes: 256 * MiB });
  });

  it("honours the OMB_DUCKDB_* overrides and ignores invalid ones", () => {
    expect(workspaceBudget({ OMB_DUCKDB_WORKSPACE_MEMORY_LIMIT: "1GiB", OMB_DUCKDB_MAX_INSTANCES: "2" }, 16 * GiB))
      .toEqual({ totalBytes: GiB, maxInstances: 2, shareBytes: 512 * MiB });
    const fallback = workspaceBudget({}, 16 * GiB);
    expect(workspaceBudget({ OMB_DUCKDB_WORKSPACE_MEMORY_LIMIT: "junk", OMB_DUCKDB_MAX_INSTANCES: "0" }, 16 * GiB)).toEqual(fallback);
    expect(workspaceBudget({ OMB_DUCKDB_MAX_INSTANCES: "abc" }, 16 * GiB).maxInstances).toBe(2);
  });
});

describe("workspace budget admission", () => {
  it("reserves before creating the instance and reports open count, reserved bytes, cap and last refusal", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake);
    fake.setProbe(() => e.budgetReport());
    expect(e.budgetReport()).toEqual({ openCount: 0, reservedBytes: 0, cap: 2, lastRefusal: null });

    const a = await e.forBot("a");
    await a.run("SELECT 1", bot);
    expect(e.budgetReport()).toEqual({ openCount: 1, reservedBytes: 512 * MiB, cap: 2, lastRefusal: null });

    const b = await e.forBot("b");
    await b.run("SELECT 1", bot);
    expect(e.budgetReport()).toEqual({ openCount: 2, reservedBytes: 2 * 512 * MiB, cap: 2, lastRefusal: null });
    // During b's create its reservation already counted.
    expect(fake.createReports[1]).toMatchObject({ openCount: 2, reservedBytes: 2 * 512 * MiB });

    await a.close();
    expect(e.budgetReport()).toEqual({ openCount: 1, reservedBytes: 512 * MiB, cap: 2, lastRefusal: null });
  });

  it("caps each instance's memory_limit at the equal workspace share", async () => {
    const big = fakeBinding();
    const e1 = budgetEngine(big, { OMB_DUCKDB_MEMORY_LIMIT: "3GB" });
    await (await e1.forBot("big")).run("SELECT 1", bot);
    expect(big.created[0]!.settings.memory_limit).toBe("512MiB");
    expect(e1.budgetReport().reservedBytes).toBe(512 * MiB);

    const small = fakeBinding();
    const e2 = budgetEngine(small, { OMB_DUCKDB_MEMORY_LIMIT: "300MiB" });
    await (await e2.forBot("small")).run("SELECT 1", bot);
    expect(small.created[0]!.settings.memory_limit).toBe("300MiB");
    expect(e2.budgetReport().reservedBytes).toBe(300 * MiB);

    const junk = fakeBinding();
    const e3 = budgetEngine(junk, { OMB_DUCKDB_MEMORY_LIMIT: "junk" });
    await (await e3.forBot("junk")).run("SELECT 1", bot);
    expect(junk.created[0]!.settings.memory_limit).toBe("512MiB");
    expect(e3.budgetReport().reservedBytes).toBe(512 * MiB);
  });

  it("refuses a new instance while every open one is busy, with engine_unavailable and the reason kept in the report", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake, { OMB_DUCKDB_MAX_INSTANCES: "1" });
    const a = await e.forBot("a");
    await a.run("SELECT 1", bot);
    const held = a.run("HOLD", bot);
    await fake.holdStarted;

    const b = await e.forBot("b");
    const refused = await failure(b.run("SELECT 1", bot));
    expect(refused.error.code).toBe("engine_unavailable");
    expect(refused.error.message).toMatch(/running queries/);
    expect(fake.forBot("b")).toHaveLength(0);
    expect(e.budgetReport()).toMatchObject({ openCount: 1, cap: 1 });
    expect(e.budgetReport().lastRefusal).toBe(refused.error.message);

    fake.release();
    await held;
    await b.run("SELECT 1", bot);
    expect(e.budgetReport().lastRefusal).toBeNull();
  });

  it("evicts an idle instance to admit a new one, and the evicted bot reopens on its next statement", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake, { OMB_DUCKDB_MAX_INSTANCES: "1" });
    const a = await e.forBot("a");
    await a.run("SELECT 1", bot);
    const b = await e.forBot("b");
    await b.run("SELECT 1", bot);
    expect(fake.forBot("a")[0]!.closed).toBe(true);
    // One instance against a 1 GiB total: its equal share is the whole total.
    expect(e.budgetReport()).toMatchObject({ openCount: 1, reservedBytes: GiB });

    await a.run("SELECT 1", bot);
    expect(fake.forBot("b")[0]!.closed).toBe(true);
    expect(fake.forBot("a")).toHaveLength(2);
    expect(e.budgetReport()).toMatchObject({ openCount: 1 });
  });

  it("refuses when an idle instance cannot close, keeps its reservation, and admits once it can", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake, { OMB_DUCKDB_MAX_INSTANCES: "1" });
    const a = await e.forBot("a");
    await a.run("SELECT 1", bot);
    fake.failClose.add("a");

    const b = await e.forBot("b");
    const refused = await failure(b.run("SELECT 1", bot));
    expect(refused.error.code).toBe("engine_unavailable");
    expect(refused.error.message).toMatch(/did not close/);
    expect(fake.forBot("b")).toHaveLength(0);
    // The failed close kept a's reservation (its whole 1 GiB share).
    expect(e.budgetReport()).toMatchObject({ openCount: 1, reservedBytes: GiB });
    expect(e.budgetReport().lastRefusal).toBe(refused.error.message);

    fake.failClose.clear();
    await b.run("SELECT 1", bot);
    expect(fake.forBot("a")[0]!.closed).toBe(true);
    expect(e.budgetReport().lastRefusal).toBeNull();
  });

  it("releases the reservation when setup fails and cleanup also throws", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake);
    fake.failSetup.add("boom");
    fake.failClose.add("boom");
    const db = await e.forBot("boom");
    await expect(db.run("SELECT 1", bot)).rejects.toThrow("setup failed (fake)");
    expect(e.budgetReport()).toEqual({ openCount: 0, reservedBytes: 0, cap: 2, lastRefusal: null });
  });

  it("releases the reservation when creating the instance fails, and the next statement retries cleanly", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake);
    fake.failCreate.add("boom");
    const db = await e.forBot("boom");
    await expect(db.run("SELECT 1", bot)).rejects.toThrow("create failed (fake)");
    expect(e.budgetReport()).toEqual({ openCount: 0, reservedBytes: 0, cap: 2, lastRefusal: null });

    fake.failCreate.clear();
    await db.run("SELECT 1", bot);
    expect(e.budgetReport()).toMatchObject({ openCount: 1, reservedBytes: 512 * MiB });
  });

  it("deleteBot and closeAll release reservations", async () => {
    const fake = fakeBinding();
    const e = budgetEngine(fake);
    await (await e.forBot("a")).run("SELECT 1", bot);
    await (await e.forBot("b")).run("SELECT 1", bot);
    expect(e.budgetReport().openCount).toBe(2);

    await e.deleteBot("a");
    expect(e.budgetReport()).toMatchObject({ openCount: 1, reservedBytes: 512 * MiB });

    await e.closeAll();
    expect(e.budgetReport()).toMatchObject({ openCount: 0, reservedBytes: 0 });
  });
});
