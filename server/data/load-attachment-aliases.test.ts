import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeDataDatabase } from "../testing/fake-data-database.ts";
import { dataRpc, type DataRpcDeps } from "./rpc.ts";
import { DataSheetStore } from "./sheet.ts";
import { DataFailure } from "./types.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(options: { concurrent?: boolean; failFirst?: boolean } = {}) {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const dir = mkdtempSync(join(tmpdir(), "omb-data-attachments-"));
  dirs.push(dir);
  const database = new FakeDataDatabase();
  const attached = new Map<string, string>();
  let attempts = 0;
  let secondAttempt!: () => void, firstDetached!: () => void;
  const bothAttempted = new Promise<void>((resolve) => { secondAttempt = resolve; });
  const firstFinished = new Promise<void>((resolve) => { firstDetached = resolve; });
  const run = database.run.bind(database);
  database.run = async (sql, runOptions) => {
    if (sql.startsWith("ATTACH") && ++attempts === 2) secondAttempt();
    if (options.concurrent && sql.startsWith("CREATE")) {
      await bothAttempted;
      if (options.failFirst && sql.startsWith('CREATE OR REPLACE TABLE "beta"')) await firstFinished;
    }
    return run(sql, runOptions);
  };
  database.onRun = (sql) => {
    const attach = /^ATTACH '([^']+)' AS "([^"]+)"/.exec(sql);
    if (attach) {
      const [, source, alias] = attach;
      if (attached.has(alias!)) throw new DataFailure({ code: "sql_error", message: `Binder Error: database with name "${alias}" already exists` });
      attached.set(alias!, new URL(source!).pathname.slice(1));
    }
    const create = /^CREATE OR REPLACE TABLE "([^"]+)" AS SELECT \* FROM "([^"]+)"/.exec(sql);
    if (create) {
      const [, name, alias] = create, source = attached.get(alias!);
      if (!source) throw new DataFailure({ code: "sql_error", message: "the source database has been detached" });
      if (options.failFirst && source === "alpha") throw new DataFailure({ code: "sql_error", message: "the first source query failed" });
      database.tables.set(name!, { columns: [{ name: "source", type: "VARCHAR" }], rows: [[source]] });
      return { columns: [], rows: [], rowCount: 0, truncated: false, elapsedMs: 1 };
    }
    const detach = /^DETACH "([^"]+)"/.exec(sql);
    if (detach) {
      const source = attached.get(detach[1]!);
      attached.delete(detach[1]!);
      if (source === "alpha") firstDetached();
    }
    return undefined;
  };
  const deps: DataRpcDeps = {
    database, sheet: new DataSheetStore({ botId: "bot-1", dir }),
    compileChart: () => { throw new Error("not a chart request"); }, validateVegaLite: async () => ({}),
    renderer: { svg: async () => "<svg/>", png: async () => Buffer.alloc(0) },
    exportRoots: () => [dir], signal: new AbortController().signal, assertActive: () => {},
  };
  const load = (name: string) => dataRpc({ method: "tools/call", params: {
    name: "data_load", arguments: { source: `postgres://db/${name}`, sheet: "public.orders", name },
  } }, deps);
  return { load, database, attached, sheet: deps.sheet };
}

describe("database imports through the Data RPC", () => {
  it("keeps concurrent source attachments distinct within the same clock tick", async () => {
    const { load, database, attached, sheet } = harness({ concurrent: true });
    const results = await Promise.all([load("alpha"), load("beta")]);
    for (const result of results) expect(result).not.toHaveProperty("isError");
    expect(database.tables.get("alpha")?.rows).toEqual([["alpha"]]);
    expect(database.tables.get("beta")?.rows).toEqual([["beta"]]);
    expect(sheet.sheet().sources.map((source) => source.name).sort()).toEqual(["alpha", "beta"]);
    expect(attached.size).toBe(0);
  });

  it("detaches a failed import without disrupting another source still being read", async () => {
    const { load, database, attached, sheet } = harness({ concurrent: true, failFirst: true });
    const [failed, succeeded] = await Promise.all([load("alpha"), load("beta")]);
    expect(failed).toMatchObject({ isError: true, structuredContent: { message: "the first source query failed" } });
    expect(succeeded).not.toHaveProperty("isError");
    expect(database.tables.has("alpha")).toBe(false);
    expect(database.tables.get("beta")?.rows).toEqual([["beta"]]);
    expect(sheet.sheet().sources.map((source) => source.name)).toEqual(["beta"]);
    expect(attached.size).toBe(0);
  });

  it("still imports and detaches sequential sources with an unchanged clock", async () => {
    const { load, database, attached } = harness();
    expect(await load("alpha")).not.toHaveProperty("isError");
    expect(attached.size).toBe(0);
    expect(await load("beta")).not.toHaveProperty("isError");
    expect(attached.size).toBe(0);
    expect(database.tables.get("alpha")?.rows).toEqual([["alpha"]]);
    expect(database.tables.get("beta")?.rows).toEqual([["beta"]]);
  });
});
