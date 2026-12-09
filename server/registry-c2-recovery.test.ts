// A flipped folder that stops, and the way back in (docs/design/threads-in-sqlite.md, section 4 (c2), "the recovery
// choice when the server stops"): the stop's record and its one line, which choices are offered (only ones that can
// work), each choice end to end, and the rule that a choice moves aside and never deletes.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { runDoctor } from "./doctor/run.ts";
import { asideFaults } from "./registry-aside.ts";
import { registryDbPath } from "./registry-db.ts";
import { FlippedRegistry } from "./registry-flipped.ts";
import { readGenerationFile, REGISTRY_GENERATION_FILE, writeGenerationFile } from "./registry-generation.ts";
import { applyRegistryRecovery, offeredChoices, REGISTRY_BACKUPS_DIR } from "./registry-recovery.ts";
import { openStoreOrStop } from "./registry-start.ts";
import { folderState, mayDiscardRows } from "./registry-state.ts";
import { readRegistryStop, REGISTRY_RETRY_EXIT_CODE, REGISTRY_STOP_EXIT_CODE, REGISTRY_STOP_FILE, RegistryLoadError, registryStopLine } from "./registry-stop.ts";
import { systemdUnit } from "./service-unit.ts";
import type { BotRecord } from "./store.ts";
import { plainBots, rowsOf, seedFlipped } from "./testing/flipped-folder.ts";
import { threadRowsFile } from "./workspace-backup-policy.ts";

class Exit extends Error {
  readonly code: number;
  constructor(code: number) { super(`exit ${code}`); this.code = code; }
}

const dirs: string[] = [], open: FlippedRegistry[] = [], lines: string[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-recovery-")); dirs.push(dir); return dir; };
const closeAll = () => { for (const one of open.splice(0)) one.close(); };

/** A server start on `dir`: the lists load, or the start ends with an exit code and one line. */
function start(dir: string) {
  closeAll();
  return openStoreOrStop(dir, () => {
    const reg = new FlippedRegistry(undefined, { dataDir: dir, log: () => {} });
    open.push(reg);
    return { reg, bots: reg.loadBots(), groups: reg.loadGroups() };
  }, { log: (line) => lines.push(line), exit: (code) => { throw new Exit(code); } });
}
const exitOf = (dir: string): number => {
  try { start(dir); } catch (error) { if (error instanceof Exit) return error.code; throw error; }
  throw new Error("the start did not stop");
};
const titles = (bot: BotRecord | undefined) => bot?.tasks?.map((task) => task.title);
const listing = (dir: string) => readdirSync(dir).sort().map((name) => { const stat = statSync(join(dir, name)); return `${name}:${stat.isFile() ? stat.size : "dir"}`; });
const aside = (dir: string) => readdirSync(dir).filter((name) => name.includes(".aside-")).sort();
const olderDatabase = (dir: string, ahead = 12) => { const seeded = seedFlipped(dir); writeGenerationFile(dir, { database: seeded.database, generation: ahead }, false); return seeded; };
const dropRow = (dir: string, id: string) => { const db = new DatabaseSync(registryDbPath(dir)); db.prepare("DELETE FROM threads WHERE thread_id = ?").run(id); db.close(); };
const removeDatabase = (dir: string) => { for (const name of readdirSync(dir)) if (name.startsWith("registry.db")) rmSync(join(dir, name)); };
/** A sound saved copy of the folder's database, as the flip release will make them. */
function saveCopy(dir: string, name = "registry-2026-12-08.db"): string {
  mkdirSync(join(dir, REGISTRY_BACKUPS_DIR), { recursive: true });
  const path = join(dir, REGISTRY_BACKUPS_DIR, name);
  const db = new DatabaseSync(registryDbPath(dir));
  db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  db.close();
  return path;
}

afterEach(() => {
  closeAll();
  asideFaults.afterRename = null;
  lines.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("the stop: one record, one line, and nothing piling up when a service restarts in a loop", () => {
  it("a healthy folder starts, writes no stop record, and clears one a former start left", () => {
    const dir = makeDir();
    seedFlipped(dir);
    expect(titles(start(dir).bots[0])).toEqual(["Hello", "Second"]);
    expect(existsSync(join(dir, REGISTRY_STOP_FILE))).toBe(false);
    writeFileSync(join(dir, REGISTRY_STOP_FILE), JSON.stringify({ id: "old", at: "", reason: "newer_generation", detail: "old", choices: ["keep-rows"] }));
    start(dir);
    expect(existsSync(join(dir, REGISTRY_STOP_FILE))).toBe(false);
  });

  it("a stop that needs a choice exits 78 with a line that names only the choices that can work", () => {
    const dir = makeDir();
    olderDatabase(dir);
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    const stop = readRegistryStop(dir)!;
    expect([stop.reason, stop.gap, stop.choices]).toEqual(["newer_generation", 7, ["keep-rows"]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^OpenMausBot startup failed: the conversation database is 7 changes behind/);
    expect(lines[0]).toContain("openmausbot doctor --data --recover registry-keep-rows");
    expect(lines[0], "nothing saves copies before the flip release, so restoring one is not offered").not.toContain("restore-copy");
    expect(lines[0]).toContain("moved aside in the data folder, never deleted");
  });

  it("five restarts of the same stop leave the same record and not one more file", () => {
    const dir = makeDir();
    olderDatabase(dir);
    exitOf(dir);
    const first = readRegistryStop(dir)!, files = listing(dir), record = readFileSync(join(dir, REGISTRY_STOP_FILE), "utf8");
    for (let restart = 0; restart < 5; restart++) expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.id).toBe(first.id);
    expect(readFileSync(join(dir, REGISTRY_STOP_FILE), "utf8")).toBe(record);
    expect(listing(dir)).toEqual(files);
  });

  it("a foreign bots.json is not copied again on every restart of a folder that stops", () => {
    const dir = makeDir();
    olderDatabase(dir);
    const edited = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[];
    edited[0]!.name = "Edited by hand";
    writeFileSync(join(dir, "bots.json"), JSON.stringify(edited, null, 1));
    for (let restart = 0; restart < 4; restart++) exitOf(dir);
    expect(readdirSync(dir).filter((name) => name.includes("unaccepted")), "the start stopped before the file was looked at").toEqual([]);
  });

  it("a lock, a full disk or a read-only folder exits 74 (try again): nothing is wrong with the data and no choice is offered", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const holder = new DatabaseSync(registryDbPath(dir));
    holder.prepare("INSERT INTO registry_meta(key, value) VALUES ('undo', ?)").run(JSON.stringify({ files: [{ file: "bots", pendingHash: "x", previousText: null }], rows: [], tombstones: [] }));
    holder.exec("BEGIN IMMEDIATE");
    try {
      expect(exitOf(dir)).toBe(REGISTRY_RETRY_EXIT_CODE);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(readRegistryStop(dir)).toMatchObject({ reason: "busy", choices: [] });
    expect(lines[0]).toContain("Nothing is wrong with your data and nothing was changed");
    expect(lines[0]).not.toMatch(/recover|restore|damaged/);
    expect(titles(start(dir).bots[0]), "starting again is the whole fix").toEqual(["Hello", "Second"]);
  });

  it("a service unit does not start a stop that needs a choice again in a loop", () => {
    expect(systemdUnit({ node: "/usr/bin/node", script: "/x/cli.mjs", serveArgs: [], user: "maus", home: "/home/maus", dataDir: "/home/maus/.openmausbot" } as never)).toContain("RestartPreventExitStatus=78");
  });
});

describe("no stop is a dead end: a choice is offered only when it can work", () => {
  it("a missing active thread: keeping the conversations gets the person back in, where it used to stop again", () => {
    const dir = makeDir();
    seedFlipped(dir);
    dropRow(dir, "t1");
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "missing_active_thread", choices: ["keep-rows"] });
    applyRegistryRecovery(dir, "keep-rows");
    expect(readRegistryStop(dir), "the stop is answered").toBeNull();
    const { reg, bots } = start(dir);
    expect([bots[0]!.threadId, titles(bots[0])]).toEqual(["t1", ["Second"]]);
    // The Store's own repair makes the active thread again around its messages, and saves.
    bots[0]!.tasks = [{ threadId: "t1", title: "Made again", createdAt: 1, updatedAt: 1 } as never, ...bots[0]!.tasks!];
    reg.writeBots(bots, true);
    expect(readGenerationFile(dir)!.accepted, "the acceptance ends with that save").toBeUndefined();
    const again = start(dir);
    expect(titles(again.bots[0])).toEqual(["Made again", "Second"]);
  });

  it("a restart before that save does not stop again either", () => {
    const dir = makeDir();
    seedFlipped(dir);
    dropRow(dir, "t1");
    exitOf(dir);
    applyRegistryRecovery(dir, "keep-rows");
    for (let restart = 0; restart < 3; restart++) expect(start(dir).bots[0]!.threadId).toBe("t1");
  });

  it("keeping the conversations works for a newer record and for a newer generation file, and is spent once used", () => {
    for (const make of [
      (dir: string) => { seedFlipped(dir, { generation: 9 }); const db = new DatabaseSync(registryDbPath(dir)); db.prepare("UPDATE registry_meta SET value = '5' WHERE key = 'generation'").run(); db.close(); writeGenerationFile(dir, { database: "db-test-1", generation: 5 }, false); },
      (dir: string) => { olderDatabase(dir); },
    ]) {
      const dir = makeDir();
      make(dir);
      expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
      const stop = readRegistryStop(dir)!;
      expect(() => applyRegistryRecovery(dir, "keep-rows", { stopId: "another-stop" })).toThrow(/earlier stop/);
      expect(applyRegistryRecovery(dir, "keep-rows", { stopId: stop.id })).toMatch(/Kept the conversations/);
      expect(aside(dir), "the generation file it replaced is moved aside").toEqual([expect.stringMatching(/^registry\.generation\.aside-\d+$/)]);
      expect(titles(start(dir).bots[0])).toEqual(["Hello", "Second"]);
      const records = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as { threadsIn: { generation: number } }[];
      expect(Math.max(...records.map((record) => record.threadsIn.generation)), "the files were written again to match").toBeLessThanOrEqual(readGenerationFile(dir)!.generation);
      expect(() => applyRegistryRecovery(dir, "keep-rows", { stopId: stop.id }), "a choice acts once").toThrow(/has not stopped/);
      expect(titles(start(dir).bots[0])).toEqual(["Hello", "Second"]);
    }
  });

  it("a missing database with nothing to go back to offers nothing, and says so instead of offering what cannot work", () => {
    const dir = makeDir();
    seedFlipped(dir);
    removeDatabase(dir);
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.choices).toEqual([]);
    expect(lines[0]).toContain("No saved copy is in this folder to go back to");
    expect(() => applyRegistryRecovery(dir, "restore-copy")).toThrow(/not possible/);
    expect(() => applyRegistryRecovery(dir, "take-inline")).toThrow(/not possible/);
  });

  it("an older version rewrote the file with threads inside and the database is gone: starting from those threads works", () => {
    const dir = makeDir();
    seedFlipped(dir);
    removeDatabase(dir);
    const flipped = JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[];
    const before = JSON.stringify(flipped.map((record, at) => ({ ...record, tasks: [{ threadId: at ? "s1" : "t1", title: "From the file" }] })));
    writeFileSync(join(dir, "bots.json"), before);
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.choices).toEqual(["take-inline"]);
    applyRegistryRecovery(dir, "take-inline");
    const state = folderState(dir);
    expect([state.flipped, state.files.allInline, mayDiscardRows(dir)], "an unflipped folder again: the JSON is its truth").toEqual([false, true, true]);
    expect((JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as BotRecord[]).map((bot) => bot.tasks![0]!.title)).toEqual(["From the file", "From the file"]);
    expect(aside(dir).map((name) => name.replace(/\d+$/, "N"))).toEqual(["bots.json.aside-N", "registry.generation.aside-N"]);
    expect(readFileSync(join(dir, aside(dir)[0]!), "utf8"), "the file as it was is kept").toBe(before);
  });

  it("starting from the last full copy is offered only when that copy is there and whole, and then works", () => {
    const dir = makeDir();
    const bots = plainBots();
    seedFlipped(dir, { bots, groups: [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }] });
    const database = readFileSync(registryDbPath(dir));
    removeDatabase(dir);
    expect(offeredChoices(dir, "db_missing")).toEqual([]);
    writeFileSync(join(dir, "bots.before-rows.json"), "{ torn");
    expect(offeredChoices(dir, "db_missing")).toEqual([]);
    writeFileSync(join(dir, "bots.before-rows.json"), JSON.stringify(plainBots()));
    expect(offeredChoices(dir, "db_missing"), "groups.json is flipped too and has no copy").toEqual([]);
    writeFileSync(join(dir, "groups.before-rows.json"), JSON.stringify([{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }]));
    expect(offeredChoices(dir, "db_missing")).toEqual(["before-rows"]);

    writeFileSync(registryDbPath(dir), database.subarray(0, 100));
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "db_damaged", choices: ["before-rows"] });
    applyRegistryRecovery(dir, "before-rows");
    expect([folderState(dir).flipped, mayDiscardRows(dir)]).toEqual([false, true]);
    expect((JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as BotRecord[])[0]!.tasks!.map((task) => task.title)).toEqual(["Hello", "Second"]);
    expect(aside(dir).map((name) => name.replace(/\d+$/, "N"))).toEqual(["bots.json.aside-N", "groups.json.aside-N", "registry.db.aside-N", "registry.generation.aside-N"]);
    expect(existsSync(join(dir, "bots.before-rows.json")), "the copy itself stays").toBe(true);
  });
});

describe("restoring a saved copy moves the database aside with its log, and never deletes", () => {
  it("is offered only for a sound copy, and puts back the newest sound one", () => {
    const dir = makeDir();
    olderDatabase(dir);
    mkdirSync(join(dir, REGISTRY_BACKUPS_DIR));
    writeFileSync(join(dir, REGISTRY_BACKUPS_DIR, "registry-2026-12-09.db"), "newer by date, and not a database");
    expect(offeredChoices(dir, "newer_generation")).toEqual(["keep-rows"]);
    saveCopy(dir);
    expect(offeredChoices(dir, "newer_generation")).toEqual(["keep-rows", "restore-copy"]);
  });

  it("the commits that were only in the log are in the set moved aside (the reviewer's reproduction)", () => {
    const live = makeDir();
    const seeded = seedFlipped(live);
    saveCopy(live);
    // A server writes today's change and is killed: the commit is in the log, which no checkpoint has copied back.
    const reg = new FlippedRegistry(undefined, { dataDir: live, log: () => {} });
    open.push(reg);
    const bots = reg.loadBots();
    reg.loadGroups();
    bots[0]!.tasks![0]!.title = "Written today";
    reg.upsertThread({ kind: "bot", id: "b1" }, "t1", "now", () => reg.writeBots(bots, true));
    const crashed = makeDir();
    cpSync(live, crashed, { recursive: true });
    expect(statSync(`${registryDbPath(crashed)}-wal`).size, "the change is in the log").toBeGreaterThan(0);
    writeGenerationFile(crashed, { database: seeded.database, generation: 50 }, false);

    expect(exitOf(crashed)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(crashed)!.choices).toEqual(["keep-rows", "restore-copy"]);
    expect(applyRegistryRecovery(crashed, "restore-copy")).toMatch(/Put back the saved copy/);
    const set = aside(crashed).filter((name) => name.startsWith("registry.db"));
    expect(set.map((name) => name.replace(/aside-\d+/, "aside-N"))).toEqual(["registry.db.aside-N", "registry.db.aside-N-shm", "registry.db.aside-N-wal"]);
    const moved = new DatabaseSync(join(crashed, set[0]!));
    expect((JSON.parse((moved.prepare("SELECT record FROM threads WHERE thread_id = 't1'").get() as { record: string }).record) as { title: string }).title, "moved aside as one database, with today's change").toBe("Written today");
    moved.close();
    expect(readdirSync(crashed).filter((name) => /^registry\.db-(wal|shm)$/.test(name)), "no log of the old database is left beside the copy").toEqual([]);
    expect(titles(start(crashed).bots[0]), "the copy is the database now").toEqual(["Hello", "Second"]);
  });

  it("a choice interrupted between its renames is finished by the next start, as one set", () => {
    const live = makeDir();
    const seeded = seedFlipped(live);
    saveCopy(live);
    const reg = new FlippedRegistry(undefined, { dataDir: live, log: () => {} });
    open.push(reg);
    const bots = reg.loadBots();
    bots[0]!.tasks![0]!.title = "Written today";
    reg.upsertThread({ kind: "bot", id: "b1" }, "t1", "now", () => reg.writeBots(bots, true));
    const crashed = makeDir();
    cpSync(live, crashed, { recursive: true });
    writeGenerationFile(crashed, { database: seeded.database, generation: 50 }, false);
    exitOf(crashed);

    asideFaults.afterRename = (from) => { if (from.endsWith("registry.db")) throw new Error("the process died here"); };
    expect(() => applyRegistryRecovery(crashed, "restore-copy")).toThrow(/died here/);
    asideFaults.afterRename = null;
    expect(existsSync(registryDbPath(crashed)), "between the renames there is no registry.db: a start stops, it never opens a database without its log").toBe(false);
    expect(readRegistryStop(crashed)!.applying?.choice).toBe("restore-copy");
    expect(() => applyRegistryRecovery(crashed, "keep-rows"), "another choice cannot cut in").toThrow(/has started/);

    expect(titles(start(crashed).bots[0])).toEqual(["Hello", "Second"]);
    expect(lines.join("\n")).toContain("finished a choice that was interrupted");
    const set = aside(crashed).filter((name) => name.startsWith("registry.db"));
    expect(new Set(set.map((name) => /aside-(\d+)/.exec(name)![1])).size, "one moment names the whole set").toBe(1);
    expect(set).toHaveLength(3);
    expect(readRegistryStop(crashed)).toBeNull();
  });
});

describe("a choice that could not be finished is never forgotten, and can be undone", () => {
  /** A folder stopped on an older database, with a saved copy, whose "restore the newest saved copy" was interrupted
   * right after the database was moved aside. Returns the saved copy's path. */
  function interruptedRestore(): { dir: string; copy: string } {
    const live = makeDir();
    const seeded = seedFlipped(live);
    const copy = saveCopy(live);
    const reg = new FlippedRegistry(undefined, { dataDir: live, log: () => {} });
    open.push(reg);
    const bots = reg.loadBots();
    reg.loadGroups();
    bots[0]!.tasks![0]!.title = "Written today";
    reg.upsertThread({ kind: "bot", id: "b1" }, "t1", "now", () => reg.writeBots(bots, true));
    const dir = makeDir();
    cpSync(live, dir, { recursive: true });
    writeGenerationFile(dir, { database: seeded.database, generation: 50 }, false);
    exitOf(dir);
    asideFaults.afterRename = (from) => { if (from.endsWith("registry.db")) throw new Error("the process died here"); };
    expect(() => applyRegistryRecovery(dir, "restore-copy")).toThrow(/died here/);
    asideFaults.afterRename = null;
    return { dir, copy: join(dir, REGISTRY_BACKUPS_DIR, copy.split(/[\\/]/).at(-1)!) };
  }

  it("the finish fails once (the copy cannot be read): the started choice is kept, and the next start finishes it (the reviewer's scenario)", () => {
    const { dir, copy } = interruptedRestore();
    renameSync(copy, `${copy}.away`);
    lines.length = 0;
    expect(exitOf(dir)).toBe(REGISTRY_RETRY_EXIT_CODE);
    const kept = readRegistryStop(dir)!;
    expect([kept.applying?.choice, kept.choices[0]], "the record still carries the choice, and offers its undo first").toEqual(["restore-copy", "put-back"]);
    const told = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: false }).checks.find((check) => check.id === "registry-stop")!;
    expect(told.summary).toContain("openmausbot doctor --data --recover registry-put-back");
    expect(lines[0]).toMatch(/a recovery choice that had started could not be finished/);
    expect(lines[0]).toContain("openmausbot doctor --data --recover registry-put-back");
    expect(lines[0]).not.toMatch(/database \(registry\.db\) is missing/);
    renameSync(`${copy}.away`, copy);
    expect(titles(start(dir).bots[0]), "the choice is finished once the copy can be read").toEqual(["Hello", "Second"]);
    expect(readRegistryStop(dir)).toBeNull();
  });

  it("it keeps failing: after three starts it is not started again by itself, and undoing the choice puts the original database back with its log", () => {
    const { dir, copy } = interruptedRestore();
    renameSync(copy, `${copy}.away`);
    expect([exitOf(dir), exitOf(dir), exitOf(dir)]).toEqual([REGISTRY_RETRY_EXIT_CODE, REGISTRY_RETRY_EXIT_CODE, REGISTRY_STOP_EXIT_CODE]);
    expect(readRegistryStop(dir)!.applying?.choice).toBe("restore-copy");
    expect(existsSync(registryDbPath(dir))).toBe(false);

    expect(applyRegistryRecovery(dir, "put-back")).toMatch(/Put back 3 files/);
    expect(readdirSync(dir).filter((name) => /^registry\.db(-wal|-shm)?$/.test(name)).sort()).toEqual(["registry.db", "registry.db-shm", "registry.db-wal"]);
    expect(readRegistryStop(dir)).toBeNull();
    // The original problem is still there, so the start asks again, with the original choices; "keep" then opens it.
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "newer_generation", choices: ["keep-rows"] });
    applyRegistryRecovery(dir, "keep-rows");
    expect(titles(start(dir).bots[0]), "with today's change, which was only in the log").toEqual(["Written today", "Second"]);
  });

  it("a set a finished choice moved aside long ago is not offered as a choice; the line names it with its date, and only the doctor puts it back", () => {
    const { dir } = interruptedRestore();
    rmSync(join(dir, REGISTRY_STOP_FILE)); // no record of that choice: as far as this stop knows, it finished long ago
    const stamp = Number(/aside-(\d+)$/.exec(readdirSync(dir).find((name) => /^registry\.db\.aside-\d+$/.test(name))!)![1]);
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    const stop = readRegistryStop(dir)!;
    expect([stop.reason, stop.choices, stop.asideAt], "not among the choices a page would show").toEqual(["db_missing", ["restore-copy"], stamp]);
    expect(offeredChoices(dir, "db_missing")).not.toContain("put-back");
    const date = new Date(stamp).toISOString().slice(0, 10);
    expect(lines.at(-1)).toContain(`An earlier choice moved a database aside on ${date}: "openmausbot doctor --data --recover registry-put-back" puts back the conversations as they were on that date; newer ones are not shown.`);
    expect(() => applyRegistryRecovery(dir, "put-back"), "the recovery API itself refuses it unless it was offered").toThrow(/not possible for this stop/);
    expect(() => applyRegistryRecovery(dir, "put-back", { stopId: stop.id }), "as the desktop's request would ask").toThrow(/not possible for this stop/);
    expect(existsSync(registryDbPath(dir))).toBe(false);
    const report = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, recover: "put-back", acquireLease: () => ({ release() {} }) });
    expect(report.checks.find((check) => check.id === "registry-stop")).toMatchObject({ status: "fixed" });
    expect(existsSync(registryDbPath(dir))).toBe(true);
    expect(exitOf(dir), "back at the stop the first choice answered").toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.reason).toBe("newer_generation");
  });

  it("the undo cuts in on a started choice only when the record offers it", () => {
    const { dir } = interruptedRestore();
    expect(() => applyRegistryRecovery(dir, "put-back"), "the choice has only been interrupted: the next start finishes it, and no undo is offered yet").toThrow(/not possible for this stop/);
    expect(readRegistryStop(dir)!.applying?.choice).toBe("restore-copy");
    expect(existsSync(registryDbPath(dir))).toBe(false);
  });

  it("a stop record with a started choice is not carried out in a folder that cannot have started it", () => {
    const dir = makeDir();
    const whole = JSON.stringify(plainBots());
    writeFileSync(join(dir, "bots.json"), whole);
    writeFileSync(join(dir, "bots.before-rows.json"), JSON.stringify([{ id: "other", name: "Other", threadId: "x", tasks: [{ threadId: "x" }] }]));
    for (const record of [
      { id: "hand-made", at: "", reason: "db_missing", detail: "", choices: ["before-rows"], applying: { choice: "before-rows", stamp: 1 } },
      { id: "hand-made", at: "", reason: "db_missing", detail: "", choices: [], applying: { choice: "take-inline", stamp: 2 } },
    ]) {
      writeFileSync(join(dir, REGISTRY_STOP_FILE), JSON.stringify(record));
      lines.length = 0;
      expect(openStoreOrStop(dir, () => "opened", { log: (line) => lines.push(line), exit: (code) => { throw new Exit(code); } })).toBe("opened");
      expect(readFileSync(join(dir, "bots.json"), "utf8")).toBe(whole);
      expect(aside(dir)).toEqual([]);
      expect(lines.join("\n")).toMatch(/names a started choice .* that this folder did not start; it was dropped and nothing was changed/);
      expect(existsSync(join(dir, REGISTRY_STOP_FILE))).toBe(false);
    }
  });
});

describe("which stops a service starts again from", () => {
  const failing = (dir: string, error: RegistryLoadError): number => {
    try { openStoreOrStop(dir, () => { throw error; }, { log: (line) => lines.push(line), exit: (code) => { throw new Exit(code); } }); } catch (caught) { if (caught instanceof Exit) return caught.code; throw caught; }
    throw new Error("did not stop");
  };

  it("an unexpected error is tried again twice, then stops like one that needs a person, with no choice offered", () => {
    const dir = makeDir();
    const boom = () => new RegistryLoadError("unexpected", "loading bots.json failed (boom)");
    expect([failing(dir, boom()), failing(dir, boom()), failing(dir, boom()), failing(dir, boom())]).toEqual([74, 74, 78, 78]);
    const record = readFileSync(join(dir, REGISTRY_STOP_FILE), "utf8");
    failing(dir, boom());
    expect(readFileSync(join(dir, REGISTRY_STOP_FILE), "utf8"), "once it has stopped for good, restarts rewrite nothing").toBe(record);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "unexpected", choices: [], repeats: 3 });
    expect(lines[1]).toContain("Nothing is wrong with your data and nothing was changed");
    expect(lines[2]).toContain("This happened on 3 starts in a row, so OpenMausBot is not started again by itself");
    expect(lines[2]).not.toMatch(/--recover|restore/);
  });

  it("two unexpected errors that alternate are counted together, and a start that loads ends the count", () => {
    const dir = makeDir();
    const one = () => new RegistryLoadError("unexpected", "loading bots.json failed (one)"), other = () => new RegistryLoadError("unexpected", "loading groups.json failed (other)");
    expect([failing(dir, one()), failing(dir, other()), failing(dir, one())]).toEqual([74, 74, 78]);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "unexpected", repeats: 3, detail: "loading bots.json failed (one)" });
    expect(openStoreOrStop(dir, () => "opened", { log: () => {}, exit: (code) => { throw new Exit(code); } })).toBe("opened");
    expect([failing(dir, one()), failing(dir, other())], "after a good start the count begins again").toEqual([74, 74]);
    // Another kind of stop in between ends the run of unexpected ones too.
    expect(failing(dir, new RegistryLoadError("busy", "in use"))).toBe(74);
    expect([failing(dir, one()), failing(dir, other())]).toEqual([74, 74]);
  });

  it("a lock, a read-only folder and a full disk are tried again however often they come back", () => {
    for (const reason of ["busy", "read_only", "no_space"] as const) {
      const dir = makeDir();
      for (let n = 0; n < 6; n++) expect(failing(dir, new RegistryLoadError(reason, "the same"))).toBe(REGISTRY_RETRY_EXIT_CODE);
      expect(readRegistryStop(dir)!.repeats).toBeUndefined();
    }
  });
});

describe("what a choice says and covers", () => {
  it("every choice that restores an older state says that conversations deleted since come back, empty", () => {
    const line = registryStopLine({ reason: "db_missing", detail: "x", choices: ["put-back", "restore-copy", "before-rows", "take-inline"] });
    for (const choice of ["restore-copy", "before-rows", "take-inline"]) {
      expect(new RegExp(`registry-${choice}" \\([^)]*conversations deleted since then come back, empty`).test(line), choice).toBe(true);
    }
    expect(line).toMatch(/registry-put-back" \(undo the choice that could not be finished/);
    expect(registryStopLine({ reason: "newer_generation", detail: "x", choices: ["keep-rows"] })).not.toContain("come back");
  });

  it("\"keep\" answers the stop it was pressed for, not another kind of evidence found afterwards", () => {
    const dir = makeDir();
    seedFlipped(dir, { generation: 9 });
    const db = new DatabaseSync(registryDbPath(dir));
    db.prepare("UPDATE registry_meta SET value = '5' WHERE key = 'generation'").run();
    db.close();
    writeGenerationFile(dir, { database: "db-test-1", generation: 5 }, false);
    dropRow(dir, "t1");
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.reason).toBe("newer_record");
    applyRegistryRecovery(dir, "keep-rows");
    expect(readGenerationFile(dir)).toMatchObject({ accepted: 5, for: "newer_record" });
    expect(exitOf(dir), "the files being newer was accepted; a missing open conversation was not").toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.reason).toBe("missing_active_thread");
    applyRegistryRecovery(dir, "keep-rows");
    expect(start(dir).bots[0]!.threadId).toBe("t1");
  });

  it("a start that stops on groups.json has written nothing for bots.json", () => {
    const dir = makeDir();
    seedFlipped(dir, { groups: [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }] });
    // bots.json as an older version left it (threads inside, one of them new): a load would add a row and write it again.
    const bots = (JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[]).map((record, at) => ({ ...record, tasks: at ? [{ threadId: "s1" }] : [{ threadId: "t1" }, { threadId: "t-new", title: "Made on the older version" }] }));
    writeFileSync(join(dir, "bots.json"), JSON.stringify(bots));
    const groups = JSON.parse(readFileSync(join(dir, "groups.json"), "utf8")) as { threadsIn: { generation: number } }[];
    groups[0]!.threadsIn.generation = 40;
    writeFileSync(join(dir, "groups.json"), JSON.stringify(groups));
    const before = { files: listing(dir).filter((name) => !/-(wal|shm):/.test(name)), bots: readFileSync(join(dir, "bots.json"), "utf8"), rows: rowsOf(dir).length, database: readFileSync(registryDbPath(dir)).length };
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.reason).toBe("newer_record");
    expect(readFileSync(join(dir, "bots.json"), "utf8")).toBe(before.bots);
    expect(rowsOf(dir).length, "no thread was added").toBe(before.rows);
    expect(readdirSync(dir).filter((name) => name.includes("unaccepted"))).toEqual([]);
    expect(listing(dir).filter((name) => !/-(wal|shm):/.test(name) && !name.startsWith(REGISTRY_STOP_FILE))).toEqual(before.files);
  });
});

describe("a choice needs a person: the doctor's own run and a plain --fix change nothing", () => {
  const lease = () => ({ release() {} });
  /** The registry's own files, by content (a read of the database may leave an empty log beside it; that is no change). */
  const snapshot = (dir: string) => readdirSync(dir).filter((name) => /^(bots|groups|registry)[.-]/.test(name) && !/-(wal|shm)$/.test(name)).sort()
    .map((name) => `${name}:${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex").slice(0, 12)}`);

  it("the doctor as a server starts, and `doctor --data --fix`, leave a stopped folder exactly as it is", () => {
    const dir = makeDir();
    olderDatabase(dir);
    exitOf(dir);
    const before = snapshot(dir);
    for (const mode of ["start", "command"] as const) {
      const report = runDoctor({ dataDir: dir, version: "0.1.200", mode, fix: true, acquireLease: lease });
      const check = report.checks.find((one) => one.id === "registry-stop")!;
      expect([check.status, check.fixable], mode).toEqual(["problem", false]);
      expect(check.summary).toContain("openmausbot doctor --data --recover registry-keep-rows");
      expect(snapshot(dir), mode).toEqual(before);
    }
    expect(exitOf(dir)).toBe(REGISTRY_STOP_EXIT_CODE);
  });

  it("a healthy flipped folder is left alone by every safe fix", () => {
    const dir = makeDir();
    seedFlipped(dir);
    start(dir);
    closeAll();
    const before = snapshot(dir);
    const report = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, acquireLease: lease });
    expect(report.checks.filter((check) => ["registry", "registry-db", "registry-stop", "temp-files"].includes(check.id)).map((check) => check.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(snapshot(dir)).toEqual(before);
    expect(rowsOf(dir)).toHaveLength(3);
  });

  it("`--recover registry-keep-rows` applies that choice under the lease and nothing else, and refuses while a server holds the folder", () => {
    const dir = makeDir();
    olderDatabase(dir);
    exitOf(dir);
    const before = snapshot(dir);
    const held = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, recover: "keep-rows", acquireLease: () => { throw new Error("held by a running server"); } });
    expect(held.fix).toMatchObject({ ran: false });
    expect(snapshot(dir)).toEqual(before);
    const wrong = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, recover: "take-inline", acquireLease: lease });
    expect(wrong.checks.find((check) => check.id === "registry-stop")!.summary).toContain("registry-take-inline is not possible for this stop");
    expect(snapshot(dir)).toEqual(before);

    const report = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, recover: "keep-rows", acquireLease: lease });
    expect(report.checks.find((check) => check.id === "registry-stop")).toMatchObject({ status: "fixed", repaired: true });
    expect(titles(start(dir).bots[0])).toEqual(["Hello", "Second"]);
    const none = runDoctor({ dataDir: dir, version: "0.1.200", mode: "command", fix: true, recover: "keep-rows", acquireLease: lease });
    expect(none.checks.find((check) => check.id === "registry-stop")!.summary).toContain("nothing to recover");
  });
});

describe("\"moves aside, never deletes\" is literally true", () => {
  it("the flipped registry and its recovery remove no file and no conversation's row", () => {
    const sources = ["registry-flipped.ts", "registry-flipped-io.ts", "registry-flipped-open.ts", "registry-flipped-load.ts", "registry-flipped-plan.ts", "registry-flipping.ts", "registry-recovery.ts", "registry-aside.ts", "registry-generation.ts", "registry-start.ts", "doctor/checks/registry-stop.ts"];
    for (const name of sources) {
      const source = readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
      expect(source, name).not.toMatch(/\b(?:rmSync|unlinkSync|rmdirSync|removeRegistryDb|moveDamagedRegistryDb)\b|\bfs\.rm\b|DROP TABLE|\bclear\b.*threads/);
      for (const match of source.matchAll(/DELETE\s+FROM\s+threads\b([^"`']*)/gi)) {
        // Two statements only: a row the undone save itself made, and the rows of an owner a person deleted.
        expect(match[1], name).toMatch(/^\s+WHERE\s+(thread_id = \?|owner_kind = \? AND owner_id = \?)$/);
      }
    }
    // The one file that is removed is the stop's own record, a control file, in the module that owns it.
    expect(readFileSync(new URL("./registry-stop.ts", import.meta.url), "utf8").match(/rmSync\(.*\);/g)).toEqual(["rmSync(registryStopPath(dataDir), { force: true });"]);
  });

  it("no workspace backup carries what was set aside, or the stop record", () => {
    for (const name of ["registry.db.aside-1796757995765", "registry.db.aside-1796757995765-wal", "registry.db.aside-1796757995765-shm", "registry.generation.aside-1", "bots.json.aside-1", "groups.json.aside-1", "bots.json.unaccepted-1", "registry.db.placing-1", REGISTRY_STOP_FILE, REGISTRY_GENERATION_FILE]) {
      expect(threadRowsFile(name), name).toBe(true);
    }
    for (const name of ["bots.json.placing-1", "groups.json.placing-1"]) expect(threadRowsFile(name), name).toBe(true);
    for (const name of ["bots.json", "groups.json", "bots.json.aside", "notes.aside-1"]) expect(threadRowsFile(name), name).toBe(false);
  });
});
