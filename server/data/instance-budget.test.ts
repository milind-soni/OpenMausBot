// A small box keeps its DuckDB instances within a share of its memory: an idle one closes to make room, an opening waits
// for a busy one to finish, and only a box whose instances all stay busy refuses. A normal machine never notices.
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { CLOSE_DRAIN_MS, createDataEngine, type DataEngineOptions } from "./engine.ts";
import { instanceSlots, InstanceBudget, type BudgetHolder } from "./instance-budget.ts";
import { DataFailure, type BotDatabase, type DataEngine } from "./types.ts";

const GiB = 1024 ** 3;
const SMALL_INSTANCE = 192 * 1024 ** 2;
const LONG_QUERY = "SELECT count(*) FROM range(100000000) x, range(100000000) y";
const root = mkdtempSync(join(tmpdir(), "omb-data-budget-"));
const engines: DataEngine[] = [];
let made = 0;

function engine(memoryBytes: number, overrides: Partial<DataEngineOptions> = {}): DataEngine {
  const folder = join(root, `engine-${made++}`);
  const created = createDataEngine({
    botFolder: (botId) => join(folder, "bots", botId),
    dataDir: join(folder, "data"),
    env: { ...process.env, OMB_DUCKDB_DIR: undefined, OMB_RESOURCES_PATH: undefined, OMB_DUCKDB_MEMORY_LIMIT: undefined },
    memoryBytes,
    ...overrides,
  });
  engines.push(created);
  return created;
}

const isOpen = (db: BotDatabase) => (db as unknown as { isOpen: boolean }).isOpen;
const bot = { connection: "bot" as const };

async function failure(promise: Promise<unknown>): Promise<DataFailure> {
  try { await promise; } catch (error) { if (error instanceof DataFailure) return error; throw error; }
  throw new Error("expected a DataFailure");
}

async function memoryLimit(db: BotDatabase): Promise<string> {
  return String((await db.run("SELECT current_setting('memory_limit')", bot)).rows[0]![0]);
}

afterAll(async () => {
  if (process.platform === "win32") return;
  await Promise.all(engines.map((e) => e.closeAll()));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, CLOSE_DRAIN_MS * 4);

describe("instance slots", () => {
  it("bounds only a small box, by a third of its memory at the small-box limit", () => {
    expect(instanceSlots(16 * GiB, SMALL_INSTANCE, {})).toBe(Infinity);
    expect(instanceSlots(2.5 * GiB + 1, SMALL_INSTANCE, {})).toBe(Infinity);
    expect(instanceSlots(2.5 * GiB, SMALL_INSTANCE, {})).toBe(4);
    expect(instanceSlots(2 * GiB, SMALL_INSTANCE, {})).toBe(3);
    expect(instanceSlots(1 * GiB, SMALL_INSTANCE, {})).toBe(1);
    expect(instanceSlots(256 * 1024 ** 2, SMALL_INSTANCE, {})).toBe(1);
  });

  it("leaves a box whose DuckDB memory is set by hand alone", () => {
    expect(instanceSlots(2 * GiB, SMALL_INSTANCE, { OMB_DUCKDB_MEMORY_LIMIT: "512MiB" })).toBe(Infinity);
  });
});

describe("the budget", () => {
  const holder = (botId: string, idle: boolean, lastUsed: number, closes = true) => {
    const one = { botId, idle, lastUsed, shuts: 0, shut: async () => { one.shuts++; if (closes) budget.release(one); return { closed: closes }; } };
    return one;
  };
  let budget: InstanceBudget;

  it("closes the least recently used idle instance, and skips one that will not close", async () => {
    const holders = new Map<string, BudgetHolder & { shuts: number }>();
    budget = new InstanceBudget(2, 1_000);
    holders.set("stuck", holder("stuck", true, 1, false));
    holders.set("older", holder("older", true, 2));
    holders.set("newer", holder("newer", true, 3));
    await budget.admit(holders.get("stuck")!);
    await budget.admit(holders.get("older")!);
    await budget.admit(holders.get("newer")!);
    expect(holders.get("stuck")!.shuts).toBe(1);
    expect(holders.get("older")!.shuts).toBe(1);
    expect(budget.open).toBe(2);
  });

  it("waits for a busy instance to go idle, then closes it", async () => {
    const busy = holder("busy", false, 1);
    budget = new InstanceBudget(1, 5_000);
    await budget.admit(busy);
    const waiting = budget.admit(holder("next", false, 2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(busy.shuts).toBe(0);
    busy.idle = true;
    budget.settled();
    await waiting;
    expect(busy.shuts).toBe(1);
    expect(budget.open).toBe(1);
  });

  it("counts each opening's wait from when it asked, not from its turn in the queue", async () => {
    const busy = holder("busy", false, 1);
    budget = new InstanceBudget(1, 150);
    await budget.admit(busy);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const refused: string[] = [];
      for (const id of ["one", "two", "three"]) void failure(budget.admit(holder(id, false, 2))).then((one) => { refused.push(one.error.code); });
      await vi.advanceTimersByTimeAsync(149);
      expect(refused).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(refused).toEqual(["engine_unavailable", "engine_unavailable", "engine_unavailable"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a normal machine", () => {
  it("keeps every bot's instance open at its usual limit, however many open at once", async () => {
    const e = engine(16 * GiB);
    const dbs = await Promise.all(Array.from({ length: 6 }, (_, i) => e.forBot(`normal-${i}`)));
    await Promise.all(dbs.map((db, i) => db.run(`CREATE TABLE t AS SELECT ${i} AS n`, bot)));
    expect(dbs.every(isOpen)).toBe(true);
    for (const db of dbs) expect(await memoryLimit(db)).toMatch(/^(2\.0 GiB|2048\.0 MiB)$/);
  });
});

describe("a small box", () => {
  it("keeps three instances open on 2 GB, closing the least recently used idle one for a fourth", async () => {
    const e = engine(2 * GiB);
    const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map((id) => e.forBot(id)));
    for (const [i, db] of [a!, b!, c!].entries()) await db.run(`CREATE TABLE t AS SELECT ${i} AS n`, bot);
    expect(await memoryLimit(c!)).toBe("192.0 MiB");
    await d!.run("CREATE TABLE t AS SELECT 3 AS n", bot);
    expect([a, b, c, d].map((db) => isOpen(db!))).toEqual([false, true, true, true]);
    // a reopens with its table, and b, now the least recently used, makes room.
    expect((await a!.run("SELECT n FROM t", bot)).rows).toEqual([[0]]);
    expect([a, b, c, d].map((db) => isOpen(db!))).toEqual([true, false, true, true]);
  });

  it("runs several bots at once without passing its share", async () => {
    const e = engine(2 * GiB);
    const dbs = await Promise.all(Array.from({ length: 7 }, (_, i) => e.forBot(`many-${i}`)));
    const instances = () => (e as unknown as { instanceBudget: InstanceBudget | null }).instanceBudget?.open ?? 0;
    let most = 0;
    const sample = setInterval(() => { most = Math.max(most, instances()); }, 1);
    try {
      const results = await Promise.all(dbs.map(async (db, i) => {
        await db.run(`CREATE TABLE t AS SELECT ${i} AS n`, bot);
        return (await db.run("SELECT n FROM t", bot)).rows;
      }));
      expect(results).toEqual(dbs.map((_, i) => [[i]]));
    } finally {
      clearInterval(sample);
    }
    expect(most).toBe(3);
    expect(dbs.filter(isOpen).length).toBeLessThanOrEqual(3);
  });

  it("waits for a busy instance to finish rather than refuse or interrupt it", async () => {
    const e = engine(1 * GiB, { budgetWaitMs: 20_000 });
    const [busy, next] = await Promise.all([e.forBot("busy"), e.forBot("next")]);
    const running = failure(busy.run(LONG_QUERY, { ...bot, timeoutMs: 1_500 }));
    await expect.poll(() => isOpen(busy)).toBe(true);
    const started = Date.now();
    expect((await next.run("SELECT 42", bot)).rows).toEqual([[42]]);
    expect(Date.now() - started).toBeGreaterThan(500);
    expect((await running).error.code).toBe("timeout");
    expect(isOpen(busy)).toBe(false);
  });

  it("refuses, plainly and retryably, only when every instance stays busy past the wait", async () => {
    const e = engine(1 * GiB, { budgetWaitMs: 200 });
    const [busy, next] = await Promise.all([e.forBot("busy"), e.forBot("next")]);
    const running = failure(busy.run(LONG_QUERY, { ...bot, timeoutMs: 1_000 }));
    await expect.poll(() => isOpen(busy)).toBe(true);
    const refused = await failure(next.run("SELECT 1", bot));
    expect(refused.error).toMatchObject({ code: "engine_unavailable", retryable: true });
    expect(refused.error.message).toContain("still running a query");
    expect((await running).error.code).toBe("timeout");
    expect((await next.run("SELECT 1", bot)).rows).toEqual([[1]]);
  });
});
