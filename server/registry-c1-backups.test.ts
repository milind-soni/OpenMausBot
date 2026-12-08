// Stage (c1) PR 12 tests (docs/design/threads-in-sqlite.md, sections 4 (c1) & 7):
// - readRegistryFolder materializes flipped folders read-only from registry.db (seq order, strips threadsIn, DM rooms untouched)
// - Workspace backups (personal & team-private) materialize bots.json and groups.json inline with no registry.db in archive
// - Cloud backup stage (prepareBackupStage) stages a matched set (registry.db + bots.json + groups.json + registry.generation)
//   without a write lock, retries on drift, and fails loudly on a flipped folder if no matched set can be captured.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { prepareBackupStage } from "./cloud-backup-stage.ts";
import { openRegistryDb, REGISTRY_DB } from "./registry-db.ts";
import { readRegistryFolder } from "./registry-folder.ts";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";

const PASSWORD = "correct horse battery staple";
const GB = 1024 ** 3;
const roomy = () => ({ free: 100 * GB, total: 200 * GB });
const scratch: string[] = [];
const envRole = process.env.OMB_CLOUD_ROLE;
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-c1-backups-"));
  scratch.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  if (envRole === undefined) delete process.env.OMB_CLOUD_ROLE; else process.env.OMB_CLOUD_ROLE = envRole;
});

/** Builds a flipped folder: bots.json & groups.json carry threadsIn (no inline tasks), threads live in registry.db. */
function createFlippedFolder(options: { generation?: string; teamPrivate?: boolean } = {}): string {
  const dir = makeDir();
  const gen = options.generation ?? "7";
  writeFileSync(join(dir, "registry.generation"), `${gen}\n`);
  writeFileSync(join(dir, "bots.json"), JSON.stringify([
    { id: "bot-1", name: "Ada", threadId: "t-shared", threadsIn: { generation: Number(gen) } },
  ]));
  writeFileSync(join(dir, "groups.json"), JSON.stringify([
    { id: "dm-1", dm: true, memberIds: ["bot-1"] },
    { id: "room-1", name: "HQ", threadId: "r-1", memberIds: ["bot-1"], threadsIn: { generation: Number(gen) } },
  ]));

  const db = openRegistryDb(dir);
  try {
    db.exec(`INSERT OR REPLACE INTO registry_meta VALUES ('layout', 'rows'), ('generation', '${gen}')`);
    const ins = db.prepare("INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
    // Insert out of seq order to prove materialization orders by seq.
    ins.run("t-second", "bot", "bot-1", 1, JSON.stringify({ threadId: "t-second", title: "Second Thread" }));
    ins.run("t-shared", "bot", "bot-1", 0, JSON.stringify({ threadId: "t-shared", title: "Shared Thread" }));
    if (options.teamPrivate) {
      ins.run("t-private", "bot", "bot-1", 2, JSON.stringify({ threadId: "t-private", title: "Private Secret" }));
    }
    ins.run("r-1", "group", "room-1", 0, JSON.stringify({ threadId: "r-1", title: "Room Thread" }));
  } finally {
    db.close();
  }

  if (options.teamPrivate) {
    // Make t-private started by a team member so a Team Cloud export strips it.
    writeFileSync(join(dir, "thread-starters.json"), JSON.stringify({
      "t-private": "p_alicealicealicealice12",
    }));
  }
  return dir;
}

describe("readRegistryFolder materialization", () => {
  it("materializes flipped bots & rooms from registry.db in seq order, strips threadsIn, and leaves DM rooms untouched", () => {
    const dir = createFlippedFolder();
    const folder = readRegistryFolder(dir);

    expect(folder.materialized("bots")).toBe(true);
    expect(folder.materialized("rooms")).toBe(true);

    const bots = folder.records("bots") as { id: string; threadsIn?: unknown; tasks: { threadId: string; title: string }[] }[];
    expect(bots).toHaveLength(1);
    expect(bots[0]!.threadsIn).toBeUndefined();
    expect(bots[0]!.tasks.map((t) => t.threadId)).toEqual(["t-shared", "t-second"]);
    expect(folder.text("bots")).toContain("Shared Thread");
    expect(folder.text("bots")).toContain("Second Thread");
    expect(folder.text("bots")).not.toContain("threadsIn");

    const rooms = folder.records("rooms") as { id: string; dm?: boolean; threadsIn?: unknown; tasks?: { threadId: string }[] }[];
    expect(rooms[0]).toEqual({ id: "dm-1", dm: true, memberIds: ["bot-1"] });
    expect(rooms[1]!.threadsIn).toBeUndefined();
    expect(rooms[1]!.tasks?.map((t) => t.threadId)).toEqual(["r-1"]);
  });

  it("never creates registry.db when reading an unflipped folder", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", tasks: [{ threadId: "t1" }] }]));
    const folder = readRegistryFolder(dir);
    expect(folder.materialized("bots")).toBe(false);
    expect(folder.records("bots")).toEqual([{ id: "b1", tasks: [{ threadId: "t1" }] }]);
    expect(existsSync(join(dir, REGISTRY_DB))).toBe(false);
  });

  it("throws loudly when records declare threadsIn but registry.db is missing", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify([{ id: "b1", threadsIn: { generation: 1 } }]));
    const folder = readRegistryFolder(dir);
    expect(() => folder.records("bots")).toThrow(/registry\.db is missing/);
    expect(() => folder.text("bots")).toThrow(/registry\.db is missing/);
  });
});

describe("materialized workspace backups from flipped folders", () => {
  async function restore(archive: string, target: string) {
    const staged = await stageWorkspaceBackup(target, archive, { password: PASSWORD });
    commitPendingWorkspaceRestore(target, staged.id);
    return applyPendingWorkspaceRestore(target);
  }

  it("exports inline format-2 bots.json and groups.json (no registry.db, no threadsIn) and restores cleanly", async () => {
    const source = createFlippedFolder();
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });

    const target = makeDir();
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(existsSync(join(target, REGISTRY_DB))).toBe(false);
    expect(existsSync(join(target, "registry.generation"))).toBe(false);

    const restoredBots = JSON.parse(readFileSync(join(target, "bots.json"), "utf8")) as { id: string; threadsIn?: unknown; tasks: { threadId: string }[] }[];
    expect(restoredBots[0]!.threadsIn).toBeUndefined();
    expect(restoredBots[0]!.tasks.map((t) => t.threadId)).toEqual(["t-shared", "t-second"]);

    const restoredRooms = JSON.parse(readFileSync(join(target, "groups.json"), "utf8")) as { id: string; dm?: boolean; threadsIn?: unknown; tasks?: { threadId: string }[] }[];
    expect(restoredRooms[0]).toEqual({ id: "dm-1", dm: true, memberIds: ["bot-1"] });
    expect(restoredRooms[1]!.threadsIn).toBeUndefined();
    expect(restoredRooms[1]!.tasks?.map((t) => t.threadId)).toEqual(["r-1"]);
  });

  it("materializes before team-private filtering so private threads are stripped on flipped folders", async () => {
    process.env.OMB_CLOUD_ROLE = "team";
    const source = createFlippedFolder({ teamPrivate: true });
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });

    const target = makeDir();
    await restore(exported.path, target);
    const restoredBots = JSON.parse(readFileSync(join(target, "bots.json"), "utf8")) as { tasks: { threadId: string }[] }[];
    expect(restoredBots[0]!.tasks.map((t) => t.threadId)).toEqual(["t-shared", "t-second"]);
  });

  it("refuses to silently back up a flipped folder whose registry.db is missing", async () => {
    const source = createFlippedFolder();
    rmSync(join(source, REGISTRY_DB));
    await expect(createWorkspaceBackup(source, { password: PASSWORD })).rejects.toThrow(/registry\.db is missing/);
  });
});

describe("Cloud backup stage matched set on flipped folders", () => {
  it("stages registry.db + bots.json + groups.json + registry.generation as one matched set", async () => {
    const dir = createFlippedFolder({ generation: "9" });
    const done = await prepareBackupStage({ dataDir: dir, disk: roomy, log: () => {}, matchRetryMs: 0 });
    expect(done.staged.sort()).toEqual(["bots.json", "groups.json", "registry.db", "registry.generation"]);
    expect(readdirSync(done.stage).sort()).toEqual(["bots.json", "groups.json", "registry.db", "registry.generation"]);
    expect(readFileSync(join(done.stage, "registry.generation"), "utf8").trim()).toBe("9");
    const check = new DatabaseSync(join(done.stage, REGISTRY_DB), { readOnly: true });
    try {
      expect((check.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n).toBe(3);
    } finally {
      check.close();
    }
  });

  it("retries when files change during snapshot and succeeds once stable", async () => {
    const dir = createFlippedFolder({ generation: "3" });
    let attempts = 0;
    const done = await prepareBackupStage({
      dataDir: dir,
      disk: roomy,
      log: () => {},
      maxMatchAttempts: 5,
      matchRetryMs: 5,
      afterRegistrySnapshot: (attempt) => {
        attempts = attempt;
        if (attempt === 1) {
          // Simulate a concurrent save touching bots.json during attempt 1.
          writeFileSync(join(dir, "bots.json"), JSON.stringify([
            { id: "bot-1", name: "Ada Renamed", threadId: "t-shared", threadsIn: { generation: 3 } },
          ]));
        }
      },
    });
    expect(attempts).toBe(2);
    expect(done.staged).toContain("registry.db");
    expect(done.staged).toContain("bots.json");
    expect(JSON.parse(readFileSync(join(done.stage, "bots.json"), "utf8"))[0].name).toBe("Ada Renamed");
  });

  it("fails loudly on a flipped folder if no matched set can be captured within max attempts", async () => {
    const dir = createFlippedFolder({ generation: "5" });
    // Mismatch: registry.generation says 6 while registry.db & bots.json say 5.
    writeFileSync(join(dir, "registry.generation"), "6\n");
    await expect(prepareBackupStage({
      dataDir: dir,
      disk: roomy,
      log: () => {},
      maxMatchAttempts: 3,
      matchRetryMs: 1,
    })).rejects.toThrow(/could not stage a matched registry set for flipped folder after 3 attempts/);
  });
});
