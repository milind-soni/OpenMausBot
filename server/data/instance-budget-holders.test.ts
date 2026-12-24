// The small-box budget counts each open instance by its database, not its bot id: a deleted bot whose instance would not
// close still holds a slot that a later opening can close, and a call of several statements is never closed between them.
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { createDataEngine, type DataEngineOptions } from "./engine.ts";
import { DataFailure, type DataEngine } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "omb-data-holders-"));
const engines: DataEngine[] = [];
const bot = { connection: "bot" as const };

afterAll(async () => {
  await Promise.all(engines.map((e) => e.closeAll().catch(() => undefined)));
  await rm(root, { recursive: true, force: true });
});

/** A binding whose instances record whether they closed, can refuse to close, and can hold an extension install open. */
function fakeBinding() {
  const created: Array<{ path: string; closed: boolean }> = [];
  const failClose = new Set<string>();
  let gate: Promise<void> | null = null;
  let openGate = () => {};
  let installStarted = () => {};
  const installing = new Promise<void>((resolve) => { installStarted = resolve; });
  const owns = (path: string, botId: string) => path.split(/[\\/]/).includes(botId);
  const result = () => ({
    statementType: 0, rowCount: 0, columnCount: 0, chunkCount: 0,
    columnName: () => "", columnType: () => ({ toString: () => "INTEGER" }), getChunk: () => ({ convertRows: () => [] }),
  });
  const binding = {
    version: () => "fake",
    DuckDBInstance: {
      create: async (path: string) => {
        const record = { path, closed: false };
        created.push(record);
        const failing = () => [...failClose].some((id) => owns(path, id));
        return {
          connect: async () => ({
            async run(sql: string) {
              if (sql.startsWith("INSTALL") && gate) { installStarted(); await gate; }
              return result();
            },
            runAndReadAll: async () => ({ getRowsJson: () => [] }),
            interrupt() {},
            closeSync() { if (failing()) throw new Error("close failed (fake)"); },
          }),
          closeSync() {
            if (failing()) throw new Error("close failed (fake)");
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
    binding: binding as unknown as NonNullable<DataEngineOptions["binding"]>,
    failClose,
    installing,
    holdInstall() { gate = new Promise<void>((resolve) => { openGate = resolve; }); },
    releaseInstall() { openGate(); gate = null; },
    forBot: (botId: string) => created.filter((c) => owns(c.path, botId)),
  };
}

/** A 1 GiB box: one slot. */
function smallEngine(fake: ReturnType<typeof fakeBinding>, budgetWaitMs: number): DataEngine {
  const folder = join(root, `engine-${engines.length}`);
  const e = createDataEngine({
    binding: fake.binding,
    botFolder: (botId) => join(folder, "bots", botId),
    dataDir: join(folder, "data"),
    env: { ...process.env, OMB_DUCKDB_MEMORY_LIMIT: undefined },
    memoryBytes: 1024 ** 3,
    budgetWaitMs,
  });
  engines.push(e);
  return e;
}

it("a deleted bot whose close failed keeps its slot only until a later opening can close it", async () => {
  const fake = fakeBinding();
  const e = smallEngine(fake, 200);
  await (await e.forBot("gone")).run("SELECT 1", bot);
  fake.failClose.add("gone");
  await e.deleteBot("gone");
  expect(fake.forBot("gone")[0]!.closed).toBe(false);

  fake.failClose.clear();
  await (await e.forBot("next")).run("SELECT 1", bot);
  expect(fake.forBot("gone")[0]!.closed).toBe(true);
});

it("a bot re-created under a deleted one's id takes a slot of its own", async () => {
  const fake = fakeBinding();
  const e = smallEngine(fake, 200);
  await (await e.forBot("same")).run("SELECT 1", bot);
  fake.failClose.add("same");
  await e.deleteBot("same");

  // The old instance is still open and will not close: the one slot is taken, so the new database waits and is refused.
  const refused = await (await e.forBot("same")).run("SELECT 1", bot).then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(DataFailure);
  expect((refused as DataFailure).error.code).toBe("engine_unavailable");
  expect(fake.forBot("same").filter((c) => !c.closed)).toHaveLength(1);
  fake.failClose.clear();
});

it("a call of several statements is not closed to make room between them", async () => {
  const fake = fakeBinding();
  const e = smallEngine(fake, 20_000);
  const a = await e.forBot("a");
  await a.run("SELECT 1", bot);
  fake.holdInstall();
  // run() with an extension: one statement installs and loads it, a second runs the query on the same instance.
  const running = a.run("SELECT 1", { ...bot, extensions: ["excel"] });
  await fake.installing;
  const waiting = (await e.forBot("b")).run("SELECT 1", bot);
  fake.releaseInstall();
  await running;
  // a kept the instance it loaded the extension into; b had to wait for the whole call.
  expect(fake.forBot("a")).toHaveLength(1);
  await waiting;
  expect(fake.forBot("a")[0]!.closed).toBe(true);
});
