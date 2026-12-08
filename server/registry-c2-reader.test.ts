import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { foldIdentity, scanFileTexts, type Sliced } from "./bots-text.ts";

function drain<T>(gen: Sliced<T>): T {
  for (;;) {
    const step = gen.next();
    if (step.done) return step.value;
  }
}
import { DATA_FORMAT, DATA_FORMAT_FILE, dataFormatAtStart, readDataFormat } from "./data-format.ts";
import { REGISTRY_DB, registryDbPath } from "./registry-db.ts";
import { readRegistryFolder } from "./registry-folder.ts";
import {
  FlippedRegistry,
  flippedFaults,
  REGISTRY_GENERATION_FILE,
  RegistryLoadError,
  writeGenerationFile,
} from "./registry-flipped.ts";
import { applyRegistryRecovery, REGISTRY_BACKUPS_DIR } from "./registry-recovery.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

const dirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-c2-reader-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  flippedFaults.failCommit = false;
  flippedFaults.failRename = false;
  flippedFaults.failRenameFile = null;
  flippedFaults.failAccept = false;
  flippedFaults.failCompensate = false;
  flippedFaults.beforeRename = null;
  flippedFaults.afterRenameBeforeAccept = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function seedFlippedFolder(
  dir: string,
  options: {
    bots?: Array<Record<string, unknown>>;
    rows?: Array<{ id: string; kind: "bot" | "group"; owner: string; seq: number; record: Record<string, unknown> }>;
    generation?: number;
    databaseId?: string;
    layout?: string;
    userVersion?: number;
    writeGenFile?: boolean;
    seedHistory?: boolean;
    tombstones?: Array<{ kind: "bot" | "group" | "thread" | "orphan"; id: string; at: number }>;
  } = {},
) {
  const generation = options.generation ?? 5;
  const databaseId = options.databaseId ?? "db-test-1";
  const bots = options.bots ?? [
    { id: "b1", name: "Nova", threadId: "t1", threadsIn: { generation } },
  ];
  const rows = options.rows ?? [
    { id: "t1", kind: "bot", owner: "b1", seq: 0, record: { threadId: "t1", title: "Hello", createdAt: 100 } },
    { id: "t2", kind: "bot", owner: "b1", seq: 1, record: { threadId: "t2", title: "Second", createdAt: 200 } },
  ];

  const botsText = `${JSON.stringify(bots, null, 2)}\n`;
  writeFileSync(join(dir, "bots.json"), botsText, "utf8");
  const groupsText = "[]\n";
  writeFileSync(join(dir, "groups.json"), groupsText, "utf8");

  const db = new DatabaseSync(registryDbPath(dir));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE threads (
        thread_id   TEXT PRIMARY KEY,
        owner_kind  TEXT NOT NULL,
        owner_id    TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        record      TEXT NOT NULL,
        deleted_at  GENERATED ALWAYS AS (json_extract(record, '$.deletedAt')) VIRTUAL
      );
      CREATE TABLE registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tombstones (kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id));
    `);
    const ins = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
    for (const r of rows) ins.run(r.id, r.kind, r.owner, r.seq, JSON.stringify(r.record));
    const set = db.prepare("INSERT INTO registry_meta(key, value) VALUES (?, ?)");
    set.run("layout", options.layout ?? "rows");
    set.run("database_id", databaseId);
    set.run("generation", String(generation));
    if (options.seedHistory !== false) {
      set.run("history.bots", JSON.stringify([{ hash: foldIdentity(drain(scanFileTexts(botsText))), state: "accepted" }]));
      set.run("history.groups", JSON.stringify([{ hash: foldIdentity(drain(scanFileTexts(groupsText))), state: "accepted" }]));
    }
    if (options.tombstones) {
      const insTomb = db.prepare("INSERT INTO tombstones(kind, id, at) VALUES (?, ?, ?)");
      for (const t of options.tombstones) insTomb.run(t.kind, t.id, t.at);
    }
    db.exec(`PRAGMA user_version = ${options.userVersion ?? 3}`);
  } finally {
    db.close();
  }

  if (options.writeGenFile !== false) {
    writeGenerationFile(dir, { databaseId, generation }, false);
  }
  return { databaseId, generation };
}

describe("Stage (c2) FlippedRegistry reader and invariants", () => {
  it("source scan: registry-flipped.ts has no removeRegistryDb and no unfiltered DELETE FROM threads", () => {
    const source = readFileSync(new URL("./registry-flipped.ts", import.meta.url), "utf8");
    expect(source).not.toContain("removeRegistryDb");
    const deletes = [...source.matchAll(/DELETE\s+FROM\s+threads\b([^\n"`']*)/gi)];
    expect(deletes.length).toBeGreaterThan(0);
    for (const match of deletes) {
      expect(match[1]).toMatch(/WHERE\s+(thread_id|owner_kind)\s*=/i);
    }
  });

  it("DATA_FORMAT is writes:2 / reads:3 and dataFormatAtStart re-stamps a flipped folder to 3", () => {
    expect(DATA_FORMAT).toEqual({ writes: 2, reads: 3 });
    const dir = makeDir();
    seedFlippedFolder(dir);
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.199", writtenAt: "2026-12-08T00:00:00Z" }));
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(3);
  });

  it("loads live rows in seq order, hides deletedAt rows, ignores tombstoned owners, and counts orphanOwners", () => {
    const dir = makeDir();
    seedFlippedFolder(dir, {
      bots: [
        { id: "b1", name: "Nova", threadId: "t1", threadsIn: { generation: 5 } },
        { id: "b-gone", name: "Deleted", threadId: "tg1", threadsIn: { generation: 5 } },
      ],
      rows: [
        { id: "t2", kind: "bot", owner: "b1", seq: 2, record: { threadId: "t2", title: "Second" } },
        { id: "t1", kind: "bot", owner: "b1", seq: 0, record: { threadId: "t1", title: "First" } },
        { id: "t-del", kind: "bot", owner: "b1", seq: 1, record: { threadId: "t-del", title: "Gone", deletedAt: 999 } },
        { id: "t-orphan", kind: "bot", owner: "b-orphan", seq: 0, record: { threadId: "t-orphan", title: "Orphan" } },
      ],
      tombstones: [{ kind: "bot", id: "b-gone", at: 123 }],
    });

    const reg = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dir });
    try {
      const bots = reg.loadBots();
      expect(bots.map((b) => b.id)).toEqual(["b1"]);
      expect("threadsIn" in (bots[0] as unknown as Record<string, unknown>)).toBe(false);
      expect(bots[0]!.tasks?.map((t) => t.threadId)).toEqual(["t1", "t2"]);
      expect(reg.health().orphanOwners).toBe(1);

      // readRegistryFolder also excludes deletedAt rows.
      const materialized = readRegistryFolder(dir).records("bots") as BotRecord[];
      expect(materialized.find((b) => b.id === "b1")?.tasks?.map((t) => t.threadId)).toEqual(["t1", "t2"]);
    } finally {
      reg.close();
    }
  });

  it("stops with RegistryLoadError when registry.db is missing, damaged, or has an unknown user_version", () => {
    const missingDir = makeDir();
    writeFileSync(join(missingDir, "bots.json"), JSON.stringify([{ id: "b1", name: "Nova", threadId: "t1", threadsIn: { generation: 5 } }]));
    const reg1 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: missingDir });
    expect(() => reg1.loadBots()).toThrowError(RegistryLoadError);
    try { reg1.loadBots(); } catch (err) { expect((err as RegistryLoadError).reason).toBe("db_missing_or_damaged"); }

    const futureDir = makeDir();
    seedFlippedFolder(futureDir, { userVersion: 99 });
    const reg2 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: futureDir });
    expect(() => reg2.loadBots()).toThrowError(RegistryLoadError);
    try { reg2.loadBots(); } catch (err) { expect((err as RegistryLoadError).reason).toBe("db_unknown_version"); }
  });

  it("enforces evidence 1 (missing active thread), evidence 2 (newer record), and evidence 3 (newer generation file)", () => {
    // Evidence 1: active thread missing.
    const d1 = makeDir();
    seedFlippedFolder(d1, {
      bots: [{ id: "b1", name: "Nova", threadId: "t-missing", threadsIn: { generation: 5 } }],
    });
    const r1 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: d1 });
    try {
      expect(() => r1.loadBots()).toThrowError(RegistryLoadError);
      try { r1.loadBots(); } catch (err) { expect((err as RegistryLoadError).reason).toBe("evidence_missing_active_thread"); }
    } finally { r1.close(); }

    // Evidence 1 exemption: a soft-deleted active thread counts as present.
    const d1Soft = makeDir();
    seedFlippedFolder(d1Soft, {
      bots: [{ id: "b1", name: "Nova", threadId: "t-soft", threadsIn: { generation: 5 } }],
      rows: [
        { id: "t-soft", kind: "bot", owner: "b1", seq: 0, record: { threadId: "t-soft", title: "Deleted", deletedAt: 500 } },
        { id: "t-live", kind: "bot", owner: "b1", seq: 1, record: { threadId: "t-live", title: "Live" } },
      ],
    });
    const r1Soft = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: d1Soft });
    try {
      const bots = r1Soft.loadBots();
      expect(bots[0]!.tasks?.map((t) => t.threadId)).toEqual(["t-live"]);
    } finally { r1Soft.close(); }

    // Evidence 2: record threadsIn.generation > db generation.
    const d2 = makeDir();
    seedFlippedFolder(d2, {
      generation: 5,
      bots: [{ id: "b1", name: "Nova", threadId: "t1", threadsIn: { generation: 9 } }],
    });
    const r2 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: d2 });
    try {
      try { r2.loadBots(); expect.unreachable(); } catch (err) {
        expect(err).toBeInstanceOf(RegistryLoadError);
        expect((err as RegistryLoadError).reason).toBe("evidence_newer_record");
      }
    } finally { r2.close(); }

    // Evidence 3: registry.generation ahead of db generation with matching databaseId.
    const d3 = makeDir();
    const { databaseId } = seedFlippedFolder(d3, { generation: 5 });
    writeGenerationFile(d3, { databaseId, generation: 12 }, false);
    const r3 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: d3 });
    try {
      try { r3.loadBots(); expect.unreachable(); } catch (err) {
        expect(err).toBeInstanceOf(RegistryLoadError);
        expect((err as RegistryLoadError).reason).toBe("evidence_newer_generation");
        expect((err as RegistryLoadError).gap).toBe(7);
      }
    } finally { r3.close(); }
  });

  it("handles unknown file hash by saving an unaccepted copy and importing missing inline threads", () => {
    const dir = makeDir();
    seedFlippedFolder(dir, {
      seedHistory: false,
      bots: [{
        id: "b1", name: "Nova", threadId: "t1", threadsIn: { generation: 5 },
        tasks: [
          { threadId: "t1", title: "Stale JSON copy" },
          { threadId: "t-new-from-old-release", title: "Created on old release" },
        ],
      }],
    });
    const reg = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dir });
    try {
      const bots = reg.loadBots();
      expect(reg.health().unacceptedFiles).toBe(1);
      expect(readdirSync(dir).some((f) => f.startsWith("bots.json.unaccepted-"))).toBe(true);
      // Existing t1 keeps its SQLite title ("Hello"), while t-new-from-old-release was imported!
      const t1 = bots[0]!.tasks?.find((t) => t.threadId === "t1");
      const tNew = bots[0]!.tasks?.find((t) => t.threadId === "t-new-from-old-release");
      expect(t1?.title).toBe("Hello");
      expect(tNew?.title).toBe("Created on old release");
    } finally {
      reg.close();
    }
  });

  it("writes row-only saves without touching bots.json, and rolls back on failed JSON rename", () => {
    const dir = makeDir();
    seedFlippedFolder(dir);
    let bots: BotRecord[] = [];
    const groups: GroupRecord[] = [];
    const reg = new FlippedRegistry(() => ({ bots, groups }), { dataDir: dir });
    try {
      bots = reg.loadBots();
      const beforeJson = readFileSync(join(dir, "bots.json"), "utf8");

      // Row-only edit: change thread title only.
      bots[0]!.tasks![0]!.title = "Updated Title";
      reg.writeBots(bots, true);
      expect(readFileSync(join(dir, "bots.json"), "utf8")).toBe(beforeJson);
      expect(reg.health().generation).toBe(6);

      // Record edit with injected rename failure: compensating commit restores rows & generation.
      const prevTitle = bots[0]!.tasks![0]!.title;
      bots[0]!.name = "Nova Renamed";
      bots[0]!.tasks![0]!.title = "Should Roll Back";
      flippedFaults.failRename = true;
      expect(() => reg.writeBots(bots, true)).toThrow(/injected bots\.json rename failure/);
      expect(reg.health().jsonWriteFailures).toBe(1);
      expect(reg.health().generation).toBe(6);

      // Reload from disk verifies compensating commit restored SQLite rows cleanly.
      reg.close();
      const reg2 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dir });
      try {
        const reloaded = reg2.loadBots();
        expect(reloaded[0]!.name).toBe("Nova");
        expect(reloaded[0]!.tasks![0]!.title).toBe(prevTitle);
      } finally {
        reg2.close();
      }
    } finally {
      reg.close();
    }
  });

  it("resolves outstanding undo on restart: promotes when rename landed, rolls back when rename did not", () => {
    // Case A: rename landed, accept commit failed -> restart promotes pending entry & keeps new state.
    const dA = makeDir();
    seedFlippedFolder(dA);
    let botsA: BotRecord[] = [];
    const rA = new FlippedRegistry(() => ({ bots: botsA, groups: [] }), { dataDir: dA });
    botsA = rA.loadBots();
    botsA[0]!.name = "Nova Committed";
    flippedFaults.failAccept = true;
    rA.writeBots(botsA, true);
    rA.close();

    const rA2 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dA });
    try {
      const loaded = rA2.loadBots();
      expect(loaded[0]!.name).toBe("Nova Committed");
      expect(rA2.health().unacceptedFiles).toBe(0);
    } finally {
      rA2.close();
    }

    // Case B: rename failed AND compensating commit failed -> restart applies undo & restores old state.
    const dB = makeDir();
    seedFlippedFolder(dB);
    let botsB: BotRecord[] = [];
    const rB = new FlippedRegistry(() => ({ bots: botsB, groups: [] }), { dataDir: dB });
    botsB = rB.loadBots();
    botsB[0]!.name = "Nova Lost";
    botsB[0]!.tasks![0]!.title = "Title Lost";
    flippedFaults.failRename = true;
    flippedFaults.failCompensate = true;
    expect(() => rB.writeBots(botsB, true)).toThrow();
    rB.close();

    const rB2 = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dB });
    try {
      const loaded = rB2.loadBots();
      expect(loaded[0]!.name).toBe("Nova");
      expect(loaded[0]!.tasks![0]!.title).toBe("Hello");
    } finally {
      rB2.close();
    }
  });

  it("applies recovery choices (keep-rows, restore-copy) without deleting replaced files", () => {
    const dir = makeDir();
    const { databaseId } = seedFlippedFolder(dir, { generation: 5 });
    mkdirSync(join(dir, REGISTRY_BACKUPS_DIR), { recursive: true });
    // Save a backup copy of the good DB.
    writeFileSync(join(dir, REGISTRY_BACKUPS_DIR, `${REGISTRY_DB}.20261208`), readFileSync(registryDbPath(dir)));
    // Advance registry.generation so startup stops on evidence 3.
    writeGenerationFile(dir, { databaseId, generation: 20 }, false);

    const stopped = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dir });
    expect(() => stopped.loadBots()).toThrowError(RegistryLoadError);
    stopped.close();

    // Recovery: keep-rows aligns registry.generation and lets the server start.
    const kept = applyRegistryRecovery(dir, "keep-rows");
    expect(kept.ok).toBe(true);
    const afterKeep = new FlippedRegistry(() => ({ bots: [], groups: [] }), { dataDir: dir });
    try {
      expect(afterKeep.loadBots()[0]!.tasks?.map((t) => t.threadId)).toEqual(["t1", "t2"]);
    } finally {
      afterKeep.close();
    }

    // Recovery: restore-copy moves current DB aside and restores backup.
    const restored = applyRegistryRecovery(dir, "restore-copy");
    expect(restored.ok).toBe(true);
    expect(readdirSync(dir).some((f) => f.startsWith(`${REGISTRY_DB}.before-restore-`))).toBe(true);
    expect(existsSync(join(dir, REGISTRY_GENERATION_FILE))).toBe(true);
  });
});
