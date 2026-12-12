import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDataEngine, quoteIdentifier } from "./engine.ts";
import { dataRpc, type DataRpcDeps } from "./rpc.ts";
import { DataSheetStore } from "./sheet.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-result-names-"));
  const engine = createDataEngine({ dataDir: join(dir, "data"), botFolder: (id) => join(dir, id) });
  cleanup.push(async () => { await engine.closeAll(); rmSync(dir, { recursive: true, force: true }); });
  const database = await engine.forBot("bot-1");
  const sheet = new DataSheetStore({ botId: "bot-1", dir });
  const deps: DataRpcDeps = {
    database, sheet,
    compileChart: () => { throw new Error("not a chart request"); }, validateVegaLite: async () => ({}),
    renderer: { svg: async () => "<svg/>", png: async () => Buffer.alloc(0) },
    exportRoots: () => [dir], signal: new AbortController().signal, assertActive: () => {},
  };
  const call = (name: string, args: Record<string, unknown>) => dataRpc({ method: "tools/call", params: { name, arguments: args } }, deps);
  const rows = async (name: string) => (await database.run(`SELECT * FROM omb_results.${quoteIdentifier(name)}`, { connection: "panel" })).rows;
  return { call, database, sheet, rows };
}

describe("explicit data_sql result names", () => {
  it("does not replace a displayed card's backing table through the name option", async () => {
    const { call, sheet, rows } = await harness();
    await call("data_show", { kind: "table", sql: "SELECT 11 AS value" });
    const card = sheet.card("c_1")!;
    const refused = await call("data_sql", { sql: "SELECT 22 AS value", name: "C_1" });
    expect(await rows(card.result!)).toEqual([[11]]);
    expect(refused).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
    expect(sheet.card(card.id)).toEqual(card);
  });

  it("protects the replacement table of an edited card as well as its original name", async () => {
    const { call, sheet, rows } = await harness();
    await call("data_show", { kind: "table", sql: "SELECT 1 AS value" });
    await call("data_show", { id: "c_1", sql: "SELECT 11 AS value" });
    const resultName = sheet.card("c_1")!.result!;
    const refused = await call("data_sql", { sql: "SELECT 22 AS value", name: resultName });
    expect(await rows(resultName)).toEqual([[11]]);
    expect(refused).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
  });

  it("keeps a first result intact while its card is still becoming ready", async () => {
    const { call, database, sheet, rows } = await harness();
    const materialise = database.materialise.bind(database);
    let reached!: () => void, release!: () => void, held = false;
    const created = new Promise<void>((resolve) => { reached = resolve; });
    const continueReady = new Promise<void>((resolve) => { release = resolve; });
    database.materialise = async (sql, name, options) => {
      const result = await materialise(sql, name, options);
      if (name === "c_1" && !held) { held = true; reached(); await continueReady; }
      return result;
    };
    const showing = call("data_show", { kind: "table", sql: "SELECT 11 AS value" });
    await created;
    let refused;
    try { refused = await call("data_sql", { sql: "SELECT 22 AS value", name: "c_1" }); }
    finally { release(); }
    expect(await showing).not.toHaveProperty("isError");
    expect(await rows("c_1")).toEqual([[11]]);
    expect(refused).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
    expect(sheet.card("c_1")).toMatchObject({ status: "ready", sql: "SELECT 11 AS value" });
  });

  it.each(["q_1", "c_1"])("keeps an existing unowned named result %s replaceable", async (name) => {
    const { call, rows } = await harness();
    expect(await call("data_sql", { sql: "SELECT 11 AS value", name })).not.toHaveProperty("isError");
    expect(await call("data_sql", { sql: "SELECT 22 AS value", name })).not.toHaveProperty("isError");
    expect(await rows(name)).toEqual([[22]]);
  });

  it("keeps ordinary named results replaceable and automatic allocations available", async () => {
    const { call, rows } = await harness();
    for (const name of ["totals", "q_summary", "c_sales"]) {
      expect(await call("data_sql", { sql: "SELECT 11 AS value", name })).not.toHaveProperty("isError");
      expect(await call("data_sql", { sql: "SELECT 22 AS value", name })).not.toHaveProperty("isError");
      expect(await rows(name)).toEqual([[22]]);
    }
    expect(await call("data_sql", { sql: "SELECT 1" })).toMatchObject({ structuredContent: { table: "omb_results.q_1" } });
  });
});

it("trims an ordered card's already evaluated rows without shadowing a source rowid column", async () => {
  const { call, database, sheet, rows } = await harness();
  await database.run("CREATE SEQUENCE visits START 1", { connection: "bot" });
  const shown = await call("data_show", {
    kind: "table", limit: 4097,
    sql: `WITH stamp AS MATERIALIZED (SELECT nextval('visits') AS value)
SELECT range::INTEGER AS rowid, value AS "stamp ""number""" FROM range(4100), stamp ORDER BY rowid DESC`,
  });
  expect(shown).toMatchObject({ structuredContent: { id: "c_1", rowCount: 4097, truncated: true } });
  const card = sheet.card("c_1")!;
  expect(card.columns?.map((column) => column.name)).toEqual(["rowid", 'stamp "number"']);
  const kept = await rows(card.result!);
  expect(kept).toHaveLength(4097);
  expect(kept.map(([rowid]) => rowid).sort((left, right) => Number(right) - Number(left)))
    .toEqual(Array.from({ length: 4097 }, (_, index) => 4099 - index));
  expect(new Set(kept.map(([, stamp]) => stamp))).toEqual(new Set(["1"]));
  expect((await database.run("SELECT nextval('visits')", { connection: "bot" })).rows).toEqual([["2"]]);

  const exported = await call("data_export", { id: card.id, format: "csv" });
  if (!("structuredContent" in exported) || !exported.structuredContent) throw new Error(JSON.stringify(exported));
  expect(exported.structuredContent.rowCount).toBe(4097);
  expect(readFileSync(String(exported.structuredContent.path), "utf8").trim().split(/\r?\n/))
    .toEqual(['rowid,"stamp ""number"""', ...Array.from({ length: 4097 }, (_, index) => `${4099 - index},1`)]);
});
