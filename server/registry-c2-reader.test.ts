// The flipped registry's reading side (docs/design/threads-in-sqlite.md, section 4 (c2)): what loads, what stops the
// start and with which reason, and what never does. The writing side is registry-c2-writer.test.ts.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_FORMAT, DATA_FORMAT_FILE, dataFormatAtStart, readDataFormat } from "./data-format.ts";
import { registryDbPath } from "./registry-db.ts";
import { FLIPPED_BUSY_TIMEOUT_MS, hashFileText } from "./registry-flipped-io.ts";
import { FlippedRegistry } from "./registry-flipped.ts";
import { readRegistryFolder } from "./registry-folder.ts";
import { generationLine, readGenerationFile, REGISTRY_GENERATION_FILE, writeGenerationFile } from "./registry-generation.ts";
import { folderState, mayDiscardRows } from "./registry-state.ts";
import { RegistryLoadError, retryReason } from "./registry-stop.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { handFlip, metaOf, plainBots, rowsOf, seedFlipped } from "./testing/flipped-folder.ts";

const dirs: string[] = [], open: FlippedRegistry[] = [], logs: string[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-reader-")); dirs.push(dir); return dir; };
const registry = (dir: string) => { const one = new FlippedRegistry(undefined, { dataDir: dir, log: (line) => logs.push(line) }); open.push(one); return one; };
const stopOf = (run: () => unknown): RegistryLoadError => {
  try { run(); } catch (error) { expect(error).toBeInstanceOf(RegistryLoadError); return error as RegistryLoadError; }
  throw new Error("the load did not stop");
};
const titles = (bot: BotRecord | undefined) => bot?.tasks?.map((task) => task.title);
const copies = (dir: string, prefix = "bots.json.unaccepted-") => readdirSync(dir).filter((name) => name.startsWith(prefix));

afterEach(() => {
  for (const one of open.splice(0)) one.close();
  logs.length = 0;
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("a flipped folder loads its records from the files and its threads from rows", () => {
  it("still reads format 3 and restores its marker on a flipped folder with an older marker", () => {
    expect(DATA_FORMAT.writes).toBe(2);
    expect(DATA_FORMAT.reads).toBeGreaterThanOrEqual(3);
    const dir = makeDir();
    seedFlipped(dir);
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.199", writtenAt: "2026-12-08T00:00:00Z" }));
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(3);
    expect(titles(registry(dir).loadBots()[0]), "the threads are intact").toEqual(["Hello", "Second"]);
  });

  it("an unflipped folder keeps its marker and is not read by the flipped registry", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots()));
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.199", writtenAt: "2026-12-08T00:00:00Z" }));
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(2);
    expect(folderState(dir).flipped).toBe(false);
  });

  it("loads live rows in list order without the flipped mark, hides a deleted thread and a deleted owner, and counts rows no file names", () => {
    const dir = makeDir();
    const bots = plainBots();
    (bots[0]!.tasks as Record<string, unknown>[]).splice(1, 0, { threadId: "t-del", title: "Gone", deletedAt: 999 });
    bots.push({ id: "b-gone", name: "Deleted", threadId: "g1", tasks: [{ threadId: "g1", title: "Its thread" }] });
    seedFlipped(dir, { bots });
    const db = new DatabaseSync(registryDbPath(dir));
    db.prepare("INSERT INTO tombstones(kind, id, at) VALUES ('bot', 'b-gone', 1)").run();
    db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES ('o1', 'bot', 'b-orphan', 0, '{\"threadId\":\"o1\"}')").run();
    db.close();

    const reg = registry(dir), loaded = reg.loadBots();
    expect(loaded.map((bot) => bot.id)).toEqual(["b1", "b2"]);
    expect("threadsIn" in loaded[0]!).toBe(false);
    expect(titles(loaded[0])).toEqual(["Hello", "Second"]);
    expect(reg.health().orphanOwners, "b-orphan's row is kept and counted").toBe(1);
    expect(rowsOf(dir).map((row) => row.id)).toContain("o1");
    expect((readRegistryFolder(dir).records("bots") as BotRecord[])[0]?.tasks?.map((task) => task.threadId), "the read-only reader hides the deleted thread too").toEqual(["t1", "t2"]);
    expect(copies(dir), "a file this server wrote makes no copy").toEqual([]);
  });

  it("a direct-message room has no rows and is never evidence; a room's threads come from rows", () => {
    const dir = makeDir();
    seedFlipped(dir, { groups: [
      { id: "dm", name: "DM", dm: true, threadId: "dm-thread", memberIds: ["b1"] },
      { id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] },
    ] });
    const groups = registry(dir).loadGroups() as (GroupRecord & { tasks?: { title?: string }[] })[];
    expect(groups.map((group) => group.id)).toEqual(["dm", "room"]);
    expect(groups[0]!.tasks).toBeUndefined();
    expect(groups[1]!.tasks?.map((task) => task.title)).toEqual(["Room thread"]);
    expect(JSON.parse(readFileSync(join(dir, "groups.json"), "utf8"))[0].threadsIn, "a direct-message room carries no flipped mark").toBeUndefined();
  });

  it("an active thread a person deleted is not a stop: the bot takes its next open thread, or a fresh one when none is left", () => {
    const dir = makeDir();
    const bots = plainBots();
    (bots[0]!.tasks as Record<string, unknown>[])[0]!.deletedAt = 500;
    (bots[1]!.tasks as Record<string, unknown>[])[0]!.deletedAt = 500;
    seedFlipped(dir, { bots });
    const loaded = registry(dir).loadBots();
    expect(loaded[0]!.threadId).toBe("t2");
    expect(titles(loaded[0])).toEqual(["Second"]);
    expect(loaded[1]!.threadId, "never the deleted thread's id again").not.toBe("s1");
    expect(loaded[1]!.tasks).toEqual([]);
  });
});

describe("a flipped folder that cannot safely load stops, with the reason that fits", () => {
  it("a missing database stops as missing; a damaged one as damaged; neither is created or removed", () => {
    const missing = makeDir();
    seedFlipped(missing);
    for (const name of readdirSync(missing)) if (name.startsWith("registry.db")) rmSync(join(missing, name));
    const stop = stopOf(() => registry(missing).loadBots());
    expect(stop.reason).toBe("db_missing");
    expect(retryReason(stop.reason)).toBe(false);
    expect(existsSync(registryDbPath(missing)), "never created").toBe(false);

    const damaged = makeDir();
    seedFlipped(damaged);
    writeFileSync(registryDbPath(damaged), "this is not a database, it is a text file that is long enough to be read as a header");
    expect(stopOf(() => registry(damaged).loadBots()).reason).toBe("db_damaged");
    expect(readFileSync(registryDbPath(damaged), "utf8"), "left where it is").toContain("not a database");
  });

  it("a database from a newer version, and one from before the flip beside flipped files, each stop with their own reason", () => {
    const newer = makeDir();
    seedFlipped(newer, { userVersion: 99 });
    expect(stopOf(() => registry(newer).loadBots()).reason).toBe("db_newer_version");

    const before = makeDir();
    seedFlipped(before, { layout: "json", userVersion: 2 });
    expect(folderState(before).flipped, "the files say flipped").toBe(true);
    expect(stopOf(() => registry(before).loadBots()).reason).toBe("db_not_flipped");
    expect(mayDiscardRows(before)).toBe(false);
  });

  it("evidence 1: a record names an active thread the database has no row for", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const db = new DatabaseSync(registryDbPath(dir));
    db.prepare("DELETE FROM threads WHERE thread_id = 't1'").run();
    db.close();
    const stop = stopOf(() => registry(dir).loadBots());
    expect(stop.reason).toBe("missing_active_thread");
    expect(stop.detail).toContain("Nova");
  });

  it("evidence 2: a record was written after a later commit than the database has", () => {
    const dir = makeDir();
    seedFlipped(dir, { generation: 9 });
    const db = new DatabaseSync(registryDbPath(dir));
    db.prepare("UPDATE registry_meta SET value = '5' WHERE key = 'generation'").run();
    db.close();
    writeGenerationFile(dir, { database: "db-test-1", generation: 5 }, false);
    const stop = stopOf(() => registry(dir).loadBots());
    expect([stop.reason, stop.gap]).toEqual(["newer_record", 4]);
  });

  it("evidence 3: the generation file names this database with a higher generation; a missing, torn or foreign file is not evidence", () => {
    const dir = makeDir();
    const { database } = seedFlipped(dir, { generation: 5 });
    writeGenerationFile(dir, { database, generation: 12 }, false);
    const stop = stopOf(() => registry(dir).loadBots());
    expect([stop.reason, stop.gap]).toEqual(["newer_generation", 7]);
    expect(stop.detail).toContain("7 changes behind");

    const file = join(dir, REGISTRY_GENERATION_FILE);
    const cases: [string, () => void][] = [
      ["missing", () => rmSync(file)],
      ["torn", () => writeFileSync(file, generationLine({ database, generation: 12 }).slice(0, 40))],
      ["a wrong checksum", () => writeFileSync(file, generationLine({ database, generation: 12 }).replace("\"generation\":12", "\"generation\":13"))],
      ["another database's", () => writeGenerationFile(dir, { database: "some-other-db", generation: 99 }, false)],
    ];
    for (const [name, make] of cases) {
      make();
      expect(titles(registry(dir).loadBots()[0]), name).toEqual(["Hello", "Second"]);
      for (const one of open.splice(0)) one.close();
    }
  });

  it("the generation file is one fixed-width line that names the database as the Cloud backup stage reads it", () => {
    const dir = makeDir();
    writeGenerationFile(dir, { database: "db-1", generation: 7 }, true);
    const text = readFileSync(join(dir, REGISTRY_GENERATION_FILE), "utf8");
    writeGenerationFile(dir, { database: "db-1", generation: 123456 }, false);
    const later = readFileSync(join(dir, REGISTRY_GENERATION_FILE), "utf8");
    expect(later.length, "rewritten in place at the same width").toBe(text.length);
    expect(JSON.parse(later.trim())).toMatchObject({ database: "db-1", generation: 123456 });
    expect(readGenerationFile(dir)).toEqual({ database: "db-1", generation: 123456 });
    expect(readdirSync(dir), "no temp file is left").toEqual([REGISTRY_GENERATION_FILE]);
  });

  it("a registry file that does not read as a list stops the start, and the file is left as it is", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const torn = readFileSync(join(dir, "bots.json"), "utf8").slice(0, 60);
    writeFileSync(join(dir, "bots.json"), torn);
    const reg = registry(dir);
    expect(stopOf(() => reg.loadBots()).reason).toBe("records_unreadable");
    expect(readFileSync(join(dir, "bots.json"), "utf8")).toBe(torn);
    expect(rowsOf(dir).length).toBe(3);

    rmSync(join(dir, "bots.json"));
    expect(stopOf(() => registry(dir).loadBots()).reason, "a missing file never reads as no bots while their rows exist").toBe("records_unreadable");
  });

  it("a record with an empty id, or a room with no memberIds, stops the start and the file is left as it is", () => {
    for (const room of [{ id: "", name: "No id", memberIds: ["b1"] }, { id: "g", name: "No members" }, { id: "g", name: "Bad members", memberIds: "b1" }]) {
      const dir = makeDir();
      seedFlipped(dir, { groups: [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }] });
      const text = JSON.stringify([JSON.parse(readFileSync(join(dir, "groups.json"), "utf8"))[0], room]);
      writeFileSync(join(dir, "groups.json"), text);
      expect(stopOf(() => registry(dir).loadGroups()).reason, JSON.stringify(room)).toBe("records_unreadable");
      expect(readFileSync(join(dir, "groups.json"), "utf8"), "nothing was written over it").toBe(text);
      for (const one of open.splice(0)) one.close();
    }
  });

  it("a record whose threadsIn is null or an empty object is not a flipped record", () => {
    for (const threadsIn of [null, {}, "yes"]) {
      const dir = makeDir();
      writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots().map((bot) => ({ ...bot, threadsIn }))));
      expect(folderState(dir).flipped, JSON.stringify(threadsIn)).toBe(false);
      expect(mayDiscardRows(dir)).toBe(true);
    }
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots().map((bot) => ({ ...bot, threadsIn: { generation: 9 } }))));
    expect(folderState(dir).flipped).toBe(true);
  });
});

describe("what passes is told apart from damage: nothing is wrong with the data, and no restore is offered", () => {
  it("waits at most a quarter of a second for a lock", () => {
    expect(FLIPPED_BUSY_TIMEOUT_MS).toBeLessThanOrEqual(250);
    const dir = makeDir();
    seedFlipped(dir);
    const reg = registry(dir);
    reg.loadBots();
    const probe = (reg as unknown as { opened: { db: DatabaseSync } }).opened.db;
    expect(Object.values(probe.prepare("PRAGMA busy_timeout").get() as object)[0]).toBe(FLIPPED_BUSY_TIMEOUT_MS);
    expect(Object.values(probe.prepare("PRAGMA wal_autocheckpoint").get() as object)[0], "no checkpoint inside a save").toBe(0);
    expect(Object.values(probe.prepare("PRAGMA synchronous").get() as object)[0], "FULL").toBe(2);
  });

  it("a second opener holding the write lock while a cut-off save must be settled stops as busy", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const holder = new DatabaseSync(registryDbPath(dir));
    holder.exec("PRAGMA journal_mode = WAL");
    holder.prepare("INSERT INTO registry_meta(key, value) VALUES ('undo', ?)").run(JSON.stringify({ files: [{ file: "bots", pendingHash: "never-written", previousText: null }], rows: [], tombstones: [] }));
    holder.exec("BEGIN IMMEDIATE");
    try {
      const stop = stopOf(() => registry(dir).loadBots());
      expect(stop.reason).toBe("busy");
      expect(retryReason(stop.reason)).toBe(true);
      expect(stop.detail).not.toMatch(/damaged|missing/);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(titles(registry(dir).loadBots()[0]), "once the lock is gone the same folder loads").toEqual(["Hello", "Second"]);
    expect(metaOf(dir, "undo"), "and the cut-off save was put back").toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that cannot be written stops as read-only", () => {
    const dir = makeDir();
    seedFlipped(dir);
    chmodSync(registryDbPath(dir), 0o400);
    chmodSync(dir, 0o500);
    const stop = stopOf(() => registry(dir).loadBots());
    expect(stop.reason).toBe("read_only");
    expect(retryReason(stop.reason)).toBe(true);
    chmodSync(dir, 0o700);
    chmodSync(registryDbPath(dir), 0o600);
    expect(titles(registry(dir).loadBots()[0])).toEqual(["Hello", "Second"]);
  });
});

describe("a registry file this server did not write", () => {
  it("is used for its settings, its threads come from rows, and one copy is kept however often the server restarts", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const edited = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[];
    edited[0]!.name = "Renamed by hand";
    writeFileSync(join(dir, "bots.json"), JSON.stringify(edited, null, 2));
    for (let start = 0; start < 4; start++) {
      const reg = registry(dir), bots = reg.loadBots();
      expect(bots[0]!.name).toBe("Renamed by hand");
      expect(titles(bots[0])).toEqual(["Hello", "Second"]);
      expect(reg.health().unacceptedFiles, `start ${start + 1}`).toBe(start === 0 ? 1 : 0);
      reg.close();
    }
    expect(copies(dir).length, "four starts, one copy").toBe(1);
    expect(JSON.parse(metaOf(dir, "history.bots")!).some((entry: { hash: string }) => entry.hash === hashFileText(readFileSync(join(dir, "bots.json"), "utf8"))), "its content is accepted from then on").toBe(true);
  });

  it("an older version's rewrite with threads inside: rows win, a thread made there is added, the file is kept as a copy and written again without threads", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const rewritten = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[];
    rewritten[0]!.tasks = [{ threadId: "t1", title: "Stale title from the file" }, { threadId: "t-new", title: "Made on the older version" }];
    rewritten[1]!.tasks = [{ threadId: "s1", title: "Solo" }];
    const text = JSON.stringify(rewritten);
    writeFileSync(join(dir, "bots.json"), text);

    const reg = registry(dir), bots = reg.loadBots();
    expect(titles(bots[0])).toEqual(["Hello", "Second", "Made on the older version"]);
    expect(copies(dir).map((name) => readFileSync(join(dir, name), "utf8"))).toEqual([text]);
    const now = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[];
    expect(now.every((record) => record.tasks === undefined && typeof (record.threadsIn as { generation?: unknown }).generation === "number")).toBe(true);
    reg.close();
    const again = registry(dir);
    expect(titles(again.loadBots()[0])).toEqual(["Hello", "Second", "Made on the older version"]);
    expect(again.health().unacceptedFiles).toBe(0);
    expect(copies(dir).length).toBe(1);
  });

  it("the file from before the flip, brought back by a power cut (its hash is accepted): rows win and no deleted thread returns", () => {
    const dir = makeDir();
    const bots = plainBots();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(bots));
    writeFileSync(join(dir, "groups.json"), "[]");
    const before = readFileSync(join(dir, "bots.json"), "utf8");
    handFlip(dir);
    const db = new DatabaseSync(registryDbPath(dir));
    const history = JSON.parse((db.prepare("SELECT value FROM registry_meta WHERE key = 'history.bots'").get() as { value: string }).value) as unknown[];
    db.prepare("UPDATE registry_meta SET value = ? WHERE key = 'history.bots'").run(JSON.stringify([{ hash: hashFileText(before), state: "accepted" }, ...history]));
    db.prepare("UPDATE threads SET record = json_set(record, '$.deletedAt', 5) WHERE thread_id = 't2'").run();
    db.close();
    writeFileSync(join(dir, "bots.json"), before);

    const reg = registry(dir);
    expect(titles(reg.loadBots()[0]), "t2 was deleted after the flip and stays deleted").toEqual(["Hello"]);
    expect(reg.health().unacceptedFiles).toBe(0);
    expect(copies(dir).length, "kept as a copy before it is written again").toBe(1);
    expect(JSON.parse(readFileSync(join(dir, "bots.json"), "utf8"))[0].tasks).toBeUndefined();
  });
});
