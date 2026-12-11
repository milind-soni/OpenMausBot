// The crash table of docs/design/threads-in-sqlite.md, section 4 (d), for what a flipped folder's saves can leave: a
// child process (testing/flipped-crash-child.ts) is killed at an injected point, with no close and no checkpoint, and
// the next start must find a state some save point had: a deleted bot stays deleted or is whole again, and the active
// thread exists. The rows of the table that need no kill are in registry-c2-reader, -writer, -recovery and -flipping.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { registryDbPath } from "./registry-db.ts";
import { FlippedRegistry } from "./registry-flipped.ts";
import { readGenerationFile, writeGenerationFile } from "./registry-generation.ts";
import { applyRegistryRecovery, offeredChoices, REGISTRY_BACKUPS_DIR } from "./registry-recovery.ts";
import { noteRegistryStop, type RegistryLoadError } from "./registry-stop.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { metaOf, rowsOf, seedFlipped, tombstonesOf } from "./testing/flipped-folder.ts";

const CHILD = fileURLToPath(new URL("./testing/flipped-crash-child.ts", import.meta.url));
const dirs: string[] = [], open: FlippedRegistry[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-crash-")); dirs.push(dir); return dir; };
const ROOM = [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }];

/** Runs the child to its kill. POSIX reports the signal; Windows reports a failed exit, and the child's last line shows
 * it did not get that far. */
function crash(dir: string, mode: string): void {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, dir, mode], { encoding: "utf8", timeout: 60_000, env: { ...process.env, OMB_BOTS_SAVE_CHECK: "" } });
  expect(result.stdout, result.stderr).not.toContain("not killed");
  expect(result.signal === "SIGKILL" || (result.status !== 0 && result.status !== null), `${mode}: ${result.stderr}`).toBe(true);
}
function start(dir: string): { reg: FlippedRegistry; bots: BotRecord[]; groups: GroupRecord[] } {
  const reg = new FlippedRegistry(undefined, { dataDir: dir, log: () => {} });
  open.push(reg);
  return { reg, bots: reg.loadBots(), groups: reg.loadGroups() };
}
const writeFileCopy = (from: string, to: string): void => writeFileSync(to, readFileSync(from));
const names = (dir: string, file = "bots") => (JSON.parse(readFileSync(join(dir, `${file}.json`), "utf8")) as { name: string }[]).map((record) => record.name);

afterEach(() => {
  for (const one of open.splice(0)) one.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("a flipped folder after a kill at each point of a save", () => {
  it("after a rows commit: the change is there (a committed transaction survives without any checkpoint)", () => {
    const dir = makeDir();
    seedFlipped(dir);
    crash(dir, "after-row-commit");
    expect(statSync(`${registryDbPath(dir)}-wal`).size, "the commit is only in the log").toBeGreaterThan(0);
    const { bots } = start(dir);
    expect(bots[0]!.tasks![0]!.title).toBe("Written just before the crash");
    expect(readGenerationFile(dir)!.generation, "the file outside the database is at most behind, which is never a stop").toBeLessThanOrEqual(Number(metaOf(dir, "generation")));
  });

  it("a record save killed between its commit and its rename: the undo is applied, the save leaves no effect", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const before = readFileSync(join(dir, "bots.json"), "utf8");
    crash(dir, "record-before-rename");
    expect(readFileSync(join(dir, "bots.json"), "utf8"), "the file is the old one").toBe(before);
    expect(metaOf(dir, "undo"), "rows newer, pending entry and undo committed").toBeDefined();
    expect(rowsOf(dir).map((row) => row.id)).toContain("t-new");

    const { bots } = start(dir);
    expect([bots[0]!.name, bots[0]!.threadId, bots[0]!.tasks!.map((task) => task.threadId)]).toEqual(["Nova", "t1", ["t1", "t2"]]);
    expect(rowsOf(dir).map((row) => row.id), "the thread the save made is gone again").not.toContain("t-new");
    expect(metaOf(dir, "undo")).toBeUndefined();
    expect(JSON.parse(metaOf(dir, "history.bots")!).every((entry: { state: string }) => entry.state === "accepted")).toBe(true);
  });

  it("a record save killed after its rename, before the accepting commit: the entry is accepted, the save stands", () => {
    const dir = makeDir();
    seedFlipped(dir);
    crash(dir, "record-after-rename");
    expect(names(dir)[0]).toBe("Renamed in the crashed save");
    expect(metaOf(dir, "undo")).toBeDefined();
    const { bots, reg } = start(dir);
    expect([bots[0]!.name, bots[0]!.threadId, bots[0]!.tasks!.map((task) => task.threadId)]).toEqual(["Renamed in the crashed save", "t-new", ["t-new", "t1", "t2"]]);
    expect(metaOf(dir, "undo")).toBeUndefined();
    expect(reg.health().unacceptedFiles).toBe(0);
  });

  it("a deleted bot whose save was killed before the rename is back with its threads", () => {
    const dir = makeDir();
    seedFlipped(dir);
    crash(dir, "delete-bot-before-rename");
    expect(tombstonesOf(dir), "the commit tombstoned it and removed its rows").toEqual(["bot:b2"]);
    expect(rowsOf(dir).some((row) => row.owner === "b2")).toBe(false);
    const { bots } = start(dir);
    expect(bots.map((bot) => [bot.id, bot.tasks!.map((task) => task.threadId)])).toEqual([["b1", ["t1", "t2"]], ["b2", ["s1"]]]);
    expect(tombstonesOf(dir)).toEqual([]);
  });

  it("a save of both files killed between its two renames: the first is written back, then the undo is applied", () => {
    const dir = makeDir();
    seedFlipped(dir, { groups: ROOM });
    crash(dir, "between-two-renames");
    expect([names(dir)[0], names(dir, "groups")[0]], "one new, one old").toEqual(["Half", "Room"]);
    const { bots, groups } = start(dir);
    expect([bots[0]!.name, groups[0]!.name]).toEqual(["Nova", "Room"]);
    expect([names(dir)[0], names(dir, "groups")[0]]).toEqual(["Nova", "Room"]);
    expect(metaOf(dir, "undo")).toBeUndefined();
  });

  it("the database's log lost after row-only commits stops on the generation file; a restore then moves today's changes aside with it", () => {
    const dir = makeDir();
    const { database } = seedFlipped(dir);
    mkdirSync(join(dir, REGISTRY_BACKUPS_DIR));
    const copy = new DatabaseSync(registryDbPath(dir));
    copy.exec(`VACUUM INTO '${join(dir, REGISTRY_BACKUPS_DIR, "registry-2026-12-08.db").replaceAll("'", "''")}'`);
    copy.close();
    crash(dir, "rows-then-crash");
    expect(readGenerationFile(dir), "two commits were recorded outside the database").toEqual({ database, generation: 7 });
    // Evidence 3 in its own right: the same folder with its log lost is a database two changes behind.
    const lost = makeDir();
    for (const name of readdirSync(dir)) if (!/-(wal|shm)$/.test(name) && statSync(join(dir, name)).isFile()) writeFileCopy(join(dir, name), join(lost, name));
    expect(start(dir).bots[0]!.tasks!.map((task) => task.title), "the crashed folder itself is whole").toEqual(["Written today", "Also today"]);
    for (const one of open.splice(0)) one.close();
    let stop: RegistryLoadError | undefined;
    try { start(lost); } catch (error) { stop = error as RegistryLoadError; }
    expect([stop?.reason, stop?.gap]).toEqual(["newer_generation", 2]);

    // And on the crashed folder, a person who restores the saved copy loses nothing for good.
    writeGenerationFile(dir, { database, generation: 50 }, false);
    try { start(dir); } catch (error) { stop = error as RegistryLoadError; }
    for (const one of open.splice(0)) one.close();
    noteRegistryStop(dir, stop!, offeredChoices(dir, stop!.reason));
    applyRegistryRecovery(dir, "restore-copy");
    const aside = readdirSync(dir).find((name) => /^registry\.db\.aside-\d+$/.test(name))!;
    expect(existsSync(join(dir, `${aside}-wal`))).toBe(true);
    const moved = new DatabaseSync(join(dir, aside));
    const titles = (moved.prepare("SELECT record FROM threads WHERE owner_id = 'b1' ORDER BY seq").all() as { record: string }[]).map((row) => (JSON.parse(row.record) as { title: string }).title);
    moved.close();
    expect(titles).toEqual(["Written today", "Also today"]);
    expect(start(dir).bots[0]!.tasks!.map((task) => task.title)).toEqual(["Hello", "Second"]);
  });
});
