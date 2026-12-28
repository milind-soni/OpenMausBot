import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

import { chartRenderer, compileChart, validateVegaLite } from "./deps.ts";
import { createDataEngine } from "./engine.ts";
import { DataSheetStore } from "./sheet.ts";
import { loadData, planLoad, type DataContext } from "./tools.ts";

const root = mkdtempSync(join(tmpdir(), "omb-load-literal-"));
const engine = createDataEngine({ botFolder: (id) => join(root, "bots", id), dataDir: join(root, "data") });
const connection = "bot" as const;

afterAll(async () => {
  await engine.closeAll();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function context(botId: string): Promise<DataContext> {
  return {
    database: await engine.forBot(botId), sheet: new DataSheetStore({ botId, dir: join(root, "sheets", botId) }),
    renderer: chartRenderer, compileChart, validateVegaLite, exportRoots: () => [root],
    signal: new AbortController().signal, connection, by: "bot",
  };
}

async function products(ctx: DataContext) {
  return (await ctx.database.run("SELECT product, amount FROM sales ORDER BY product", { connection })).rows
    .map(([product, amount]) => [product, Number(amount)]);
}

describe("literal local paths beside explicit Data globs", () => {
  it("loads an existing bracketed directory without reading a matching neighbour", async () => {
    const folder = join(root, "[Exports]");
    mkdirSync(join(folder, "nested"), { recursive: true });
    writeFileSync(join(folder, "sales.csv"), "product,amount\nPencil,3\n");
    writeFileSync(join(folder, "nested", "restock.CSV"), "product,amount\nEraser,4\n");
    mkdirSync(join(root, "E"));
    writeFileSync(join(root, "E", "other.csv"), "product,amount\nUnrelated,999\n");
    const ctx = await context("bracket-folder");
    const loaded = await loadData(ctx, { source: folder, name: "sales" });
    expect(loaded.tables[0]!.rowCount).toBe(2);
    expect(await products(ctx)).toEqual([["Eraser", 4], ["Pencil", 3]]);
    expect(ctx.sheet.sheet().sources[0]).toMatchObject({ kind: "folder", source: folder });
    const filenames = (await ctx.database.run("SELECT filename FROM sales", { connection })).rows.flat();
    expect(new Set(filenames)).toEqual(new Set([join(folder, "sales.csv"), join(folder, "nested", "restock.CSV")]));
  });

  it("keeps a bracketed single CSV's name and columns", async () => {
    const file = join(root, "sales [2026].csv");
    writeFileSync(file, "product,amount\nNotebook,5\n");
    const ctx = await context("bracket-file");
    const loaded = await loadData(ctx, { source: file });
    expect(loaded.tables.map((table) => table.name)).toEqual(["sales_2026"]);
    expect(loaded.tables[0]!.columns.map((column) => column.name)).toEqual(["product", "amount"]);
    expect((await ctx.database.run("SELECT product, amount FROM sales_2026", { connection })).rows)
      .toEqual([["Notebook", "5"]]);
    expect(ctx.sheet.sheet().sources[0]).toMatchObject({ kind: "csv", source: file });
  });

  it("preserves an explicitly supplied character-class glob", async () => {
    for (const [folder, amount] of [["A", 1], ["B", 2], ["[AB]", 999]] as const) {
      mkdirSync(join(root, folder));
      writeFileSync(join(root, folder, "sales.csv"), `product,amount\n${folder},${amount}\n`);
    }
    const ctx = await context("explicit-glob");
    await loadData(ctx, { source: join(root, "[AB]", "*.csv"), name: "sales" });
    expect(await products(ctx)).toEqual([["A", 1], ["B", 2]]);
  });

  it("still discovers nested compressed and upper-case files in ordinary folders", async () => {
    const folder = join(root, "ordinary");
    mkdirSync(join(folder, "nested"), { recursive: true });
    writeFileSync(join(folder, "sales.csv.gz"), gzipSync("product,amount\nPencil,3\n"));
    writeFileSync(join(folder, "nested", "restock.CSV"), "product,amount\nEraser,4\n");
    const ctx = await context("ordinary");
    await loadData(ctx, { source: folder, name: "sales", kind: "folder" });
    expect(await products(ctx)).toEqual([["Eraser", 4], ["Pencil", 3]]);
  });

  it.each(["missing.csv", "missing-*.csv"])("leaves the existing table intact for %s", async (file) => {
    const ctx = await context(file === "missing.csv" ? "missing-file" : "missing-glob");
    await ctx.database.run("CREATE TABLE sales AS SELECT 42 AS kept", { connection });
    await expect(loadData(ctx, { source: join(root, file), name: "sales" })).rejects.toThrow(/does not exist|No files found/);
    expect((await ctx.database.run("SELECT * FROM sales", { connection })).rows).toEqual([[42]]);
    expect(ctx.sheet.sheet().sources).toEqual([]);
  });
});

describe("a file that holds a secret", () => {
  it("is refused by its own name, and inside the private secret folder, before anything is read", async () => {
    const ctx = await context("secret-sources");
    for (const name of ["id_rsa", "credentials", "notes.pem", "app.env", "store.keystore"]) {
      const file = join(root, name);
      writeFileSync(file, "product,amount\nPencil,3\n");
      await expect(loadData(ctx, { source: file }), name).rejects.toThrow(/holds a secret/);
    }
    const card = join(root, ".openmausbot-secrets", "thread-1", "card");
    mkdirSync(dirname(card), { recursive: true });
    writeFileSync(card, "product,amount\nPencil,3\n");
    await expect(loadData(ctx, { source: card })).rejects.toThrow(/holds a secret/);
    expect(ctx.sheet.sheet().sources).toEqual([]);

    // The ordinary file beside them still loads.
    const ordinary = join(root, "ordinary.csv");
    writeFileSync(ordinary, "product,amount\nPencil,3\n");
    expect((await loadData(ctx, { source: ordinary, name: "ordinary" })).tables[0]!.rowCount).toBe(1);

    // A kind that names a URL must not carry a local path past the guard.
    const secretCsv = join(root, ".openmausbot-secrets", "thread-1", "card.csv");
    writeFileSync(secretCsv, "product,amount\nPencil,3\n");
    await expect(loadData(ctx, { source: secretCsv, kind: "url" })).rejects.toThrow(/holds a secret/);
    await expect(loadData(ctx, { source: join(root, "id_rsa"), kind: "url" })).rejects.toThrow(/holds a secret/);
  });

  it("refuses a folder or a pattern whose selection includes one, and still loads a clean one", async () => {
    const ctx = await context("secret-selection");
    const mixed = join(root, "mixed");
    mkdirSync(mixed, { recursive: true });
    writeFileSync(join(mixed, "ok.csv"), "product,amount\nPencil,3\n");
    writeFileSync(join(mixed, "credentials.csv"), "product,amount\nPencil,3\n");
    await expect(loadData(ctx, { source: mixed, kind: "folder", name: "mixed" })).rejects.toThrow(/includes a file that holds a secret/u);
    await expect(loadData(ctx, { source: join(mixed, "*.csv"), name: "mixed_glob" })).rejects.toThrow(/includes a file that holds a secret/u);
    expect(ctx.sheet.sheet().sources).toEqual([]);

    const clean = join(root, "clean-folder");
    mkdirSync(clean, { recursive: true });
    writeFileSync(join(clean, "ok.csv"), "product,amount\nPencil,3\n");
    expect((await loadData(ctx, { source: clean, kind: "folder", name: "clean" })).tables[0]!.rowCount).toBe(1);
  });

  it("refuses the whole folder before making any table, so a later family cannot leave one behind", async () => {
    const ctx = await context("secret-multifamily");
    const folder = join(root, "multifamily");
    mkdirSync(folder, { recursive: true });
    // Read in name order on the file systems these run on, so the clean family is built first and the bad one second.
    writeFileSync(join(folder, "aaa.json"), "{\"product\":\"Pencil\"}\n");
    writeFileSync(join(folder, "credentials.csv"), "product,amount\nPencil,3\n");
    await expect(loadData(ctx, { source: folder, kind: "folder", name: "multifamily" })).rejects.toThrow(/includes a file that holds a secret/u);
    expect(ctx.sheet.sheet().sources).toEqual([]);
    expect((await ctx.database.listTables()).map((table) => table.name)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("refuses a link inside a selected folder that points at a secret", async () => {
    const ctx = await context("secret-link");
    const key = join(root, "id_rsa");
    writeFileSync(key, "product,amount\nPencil,3\n");
    const folder = join(root, "linked-folder");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "ok.csv"), "product,amount\nPencil,3\n");
    symlinkSync(key, join(folder, "innocent.csv"));
    await expect(loadData(ctx, { source: folder, kind: "folder", name: "linked" })).rejects.toThrow(/includes a file that holds a secret/u);
  });
});

describe("what planLoad refuses before it reads", () => {
  it("reads a Windows drive letter as a path, not as a URL scheme", () => {
    expect(() => planLoad({ source: "c://x/.openmausbot-secrets/thread-1/card.csv" })).toThrow(/holds a secret/u);
  });

  it("leaves a database connection string, which is not a path, alone", () => {
    const options = "dbname=analytics sslrootcert=/etc/ssl/company.pem";
    expect(() => planLoad({ source: options, kind: "postgres" })).toThrow(/public network host/u);
    expect(() => planLoad({ source: "host=localhost " + options, kind: "postgres" })).toThrow(/public network host/u);
    expect(planLoad({ source: "host=db.example.com " + options, kind: "postgres" })[0]!.kind).toBe("postgres");
  });

  it("treats a scheme no branch serves as the local path it will become", () => {
    expect(() => planLoad({ source: "local://credentials.csv" })).toThrow(/holds a secret/u);
  });

  it.runIf(process.platform === "win32" || process.platform === "darwin")("folds case where the file system does", () => {
    expect(() => planLoad({ source: ".OPENMAUSBOT-SECRETS/thread-1/card.csv" })).toThrow(/holds a secret/u);
  });
});
