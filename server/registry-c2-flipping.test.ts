// The states an unfinished flip, a restore or an older release can leave (the crash table of
// docs/design/threads-in-sqlite.md, section 4 (d), and "which copy wins is decided per file" in 4 (c2)). This release
// flips no folder; these folders are made by hand, the way each state would look.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_FORMAT_FILE, dataFormatAtStart, readDataFormat } from "./data-format.ts";
import { registryDbPath } from "./registry-db.ts";
import { hashFileText } from "./registry-flipped-io.ts";
import { FlippedRegistry } from "./registry-flipped.ts";
import { settleFlippingAtStart } from "./registry-flipping.ts";
import { folderState, mayDiscardRows } from "./registry-state.ts";
import type { BotRecord } from "./store.ts";
import { handFlip, metaOf, plainBots, rowsOf } from "./testing/flipped-folder.ts";

const dirs: string[] = [], open: FlippedRegistry[] = [], logs: string[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-flipping-")); dirs.push(dir); return dir; };
const load = (dir: string) => { const reg = new FlippedRegistry(undefined, { dataDir: dir, log: (line) => logs.push(line) }); open.push(reg); return { reg, bots: reg.loadBots(), groups: reg.loadGroups() }; };
const titles = (bot: BotRecord | undefined) => bot?.tasks?.map((task) => task.title);
const ROOM = [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }];

/** A folder as the flip's step 3 leaves it: the database says "flipping" and holds every thread, the files still hold
 * their threads inside, and `flip` records each file's hash. `marker`: step 4 has run too. */
function afterStep3(dir: string, marker = false): { bots: string; groups: string } {
  const bots = JSON.stringify(plainBots()), groups = JSON.stringify(ROOM);
  writeFileSync(join(dir, "bots.json"), bots);
  writeFileSync(join(dir, "groups.json"), groups);
  const flip = { at: 1, by: "test", hashes: { bots: hashFileText(bots), groups: hashFileText(groups) }, threads: 4, ...(marker ? { marker: true } : {}) };
  handFlip(dir, { layout: "flipping", stripFiles: false, meta: { flip: JSON.stringify(flip) } });
  return { bots, groups };
}
const editTitle = (dir: string, title: string) => {
  const bots = plainBots();
  (bots[0]!.tasks as { title: string }[])[0]!.title = title;
  writeFileSync(join(dir, "bots.json"), JSON.stringify(bots));
};
const setRowTitle = (dir: string, id: string, title: string) => {
  const db = new DatabaseSync(registryDbPath(dir));
  db.prepare("UPDATE threads SET record = json_set(record, '$.title', ?) WHERE thread_id = ?").run(title, id);
  db.close();
};

afterEach(() => {
  for (const one of open.splice(0)) one.close();
  logs.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("a flip that began and did not finish", () => {
  it("after step 3 (marker still 2): flipped by the database, the marker is written, and the threads come from rows", () => {
    const dir = makeDir();
    afterStep3(dir);
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.201", writtenAt: "2026-12-08T00:00:00Z" }));
    expect(folderState(dir)).toMatchObject({ flipped: true, reason: "registry.db has layout \"flipping\"" });
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(3);
    expect(settleFlippingAtStart(dir, 2), "the files are as the flip left them: nothing to hand back").toBe(false);
    setRowTitle(dir, "t1", "Newer in the rows");
    const { bots, reg } = load(dir);
    expect(titles(bots[0])).toEqual(["Newer in the rows", "Second"]);
    expect(reg.health().layout).toBe("flipping");
    expect(metaOf(dir, "layout"), "this release finishes no flip").toBe("flipping");
  });

  it("after step 3, then an older release ran and saved: the JSON wins, and the database goes back to the unflipped layout", () => {
    const dir = makeDir();
    afterStep3(dir);
    editTitle(dir, "Saved by the older release");
    expect(settleFlippingAtStart(dir, 2, (line) => logs.push(line))).toBe(true);
    expect(logs.join("\n")).toMatch(/older version saved/);
    const state = folderState(dir);
    expect([state.flipped, state.db], "unflipped, at the version the unflipped code rebuilds").toEqual([false, { kind: "ok", version: 2, layout: "json" }]);
    expect(mayDiscardRows(dir)).toBe(true);
    expect(metaOf(dir, "flip")).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, "bots.json"), "utf8"))[0].tasks[0].title, "the file is not touched").toBe("Saved by the older release");
    expect(settleFlippingAtStart(dir, 2), "and it is settled once").toBe(false);
  });

  it("a hand-back is decided before the marker is re-stamped, and leaves the marker at 2 so older releases can open the folder", () => {
    const dir = makeDir();
    afterStep3(dir);
    editTitle(dir, "Saved by the older release");
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.198", writtenAt: "2026-12-08T00:00:00Z" }));
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect([folderState(dir).flipped, readDataFormat(dir)?.format]).toEqual([false, 2]);
  });

  it("once this release has gone on from the rows, no later start hands them back (the reviewer's scenario)", () => {
    const dir = makeDir();
    afterStep3(dir);
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 2, writtenBy: "0.1.201", writtenAt: "2026-12-08T00:00:00Z" }));
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(3);
    expect(JSON.parse(metaOf(dir, "flip")!).marker, "the database now says the marker was written").toBe(true);
    // This release runs, and a person starts a conversation: it exists only as a row.
    const first = load(dir);
    first.bots[0]!.tasks = [{ threadId: "t-new", title: "Started on this release", createdAt: 9, updatedAt: 9 } as never, ...first.bots[0]!.tasks!];
    first.reg.upsertThreads({ kind: "bot", id: "b1" }, ["t-new"], "now", () => first.reg.writeBots(first.bots, true));
    first.reg.close();
    // Both registry files are then replaced by whole files with another hash (a sync tool, a hand copy), marker and all.
    editTitle(dir, "Put back by a sync tool");
    writeFileSync(join(dir, "groups.json"), JSON.stringify([{ ...ROOM[0], name: "Room, older" }]));
    for (const marker of [3, 2]) {
      writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: marker, writtenBy: "0.1.201", writtenAt: "2026-12-08T00:00:00Z" }));
      dataFormatAtStart("stamp", dir, "0.1.200");
      expect(settleFlippingAtStart(dir, marker), `marker ${marker}`).toBe(false);
      expect([folderState(dir).flipped, readDataFormat(dir)?.format, metaOf(dir, "layout")]).toEqual([true, 3, "flipping"]);
    }
    expect(titles(load(dir).bots[0]), "the conversation made on this release is still there").toEqual(["Started on this release", "Hello", "Second"]);
  });

  it("after step 4 (marker set), a file with another hash: no older release can have run, so the rows win and the file is kept as a copy", () => {
    const dir = makeDir();
    afterStep3(dir, true);
    editTitle(dir, "Put back by a sync tool");
    expect(settleFlippingAtStart(dir, 2)).toBe(false);
    expect(folderState(dir).flipped).toBe(true);
    const { bots, reg } = load(dir);
    expect(titles(bots[0])).toEqual(["Hello", "Second"]);
    expect(reg.health().unacceptedFiles).toBe(1);
    const copy = readdirSync(dir).find((name) => name.startsWith("bots.json.unaccepted-"))!;
    expect(readFileSync(join(dir, copy), "utf8")).toContain("Put back by a sync tool");
    expect(rowsOf(dir)).toHaveLength(4);
  });

  it("no doubt hands a database back: a marker, a flipped record, a file that is not whole, or no flip record at all", () => {
    const flipped = makeDir();
    afterStep3(flipped);
    const half = plainBots().map((bot, at) => at ? bot : { id: bot.id, name: bot.name, threadId: bot.threadId, threadsIn: { generation: 6 } });
    writeFileSync(join(flipped, "bots.json"), JSON.stringify(half));
    expect(settleFlippingAtStart(flipped, 2)).toBe(false);

    const torn = makeDir();
    afterStep3(torn);
    writeFileSync(join(torn, "bots.json"), "[{ torn");
    expect(settleFlippingAtStart(torn, 2)).toBe(false);

    const noThreads = makeDir();
    afterStep3(noThreads);
    writeFileSync(join(noThreads, "bots.json"), JSON.stringify(plainBots().map(({ tasks: _tasks, ...bot }) => bot)));
    expect(settleFlippingAtStart(noThreads, 2)).toBe(false);

    const noRecord = makeDir();
    writeFileSync(join(noRecord, "bots.json"), JSON.stringify(plainBots()));
    handFlip(noRecord, { layout: "flipping", stripFiles: false });
    editTitle(noRecord, "Another hash");
    expect(settleFlippingAtStart(noRecord, 2)).toBe(false);

    const rows = makeDir();
    writeFileSync(join(rows, "bots.json"), JSON.stringify(plainBots()));
    handFlip(rows, { stripFiles: false });
    editTitle(rows, "Another hash");
    expect(settleFlippingAtStart(rows, 2), "a finished flip is never handed back").toBe(false);
    for (const dir of [flipped, torn, noThreads, noRecord, rows]) {
      const db = new DatabaseSync(registryDbPath(dir), { readOnly: true });
      try { expect(Number(db.prepare("PRAGMA user_version").get()!.user_version), dir).toBe(3); } finally { db.close(); }
    }
  });

  it("during step 5, between the two renames: bots.json new (pending), groups.json still whole with an equal hash; rows for both", () => {
    const dir = makeDir();
    const { groups } = afterStep3(dir, true);
    // bots.json as the flip's rename leaves it, its hash pending in the history.
    const flippedBots = `[${plainBots().map(({ tasks: _tasks, ...bot }) => JSON.stringify({ ...bot, threadsIn: { generation: 5 } })).join(",")}]\n`;
    writeFileSync(join(dir, "bots.json"), flippedBots);
    const db = new DatabaseSync(registryDbPath(dir));
    const history = JSON.parse((db.prepare("SELECT value FROM registry_meta WHERE key = 'history.bots'").get() as { value: string }).value) as unknown[];
    db.prepare("UPDATE registry_meta SET value = ? WHERE key = 'history.bots'").run(JSON.stringify([...history, { hash: hashFileText(flippedBots), state: "pending" }]));
    db.close();
    setRowTitle(dir, "r1", "Newer in the rows");
    const loaded = load(dir);
    expect(titles(loaded.bots[0])).toEqual(["Hello", "Second"]);
    expect((loaded.groups[0] as unknown as BotRecord).tasks!.map((task) => task.title)).toEqual(["Newer in the rows"]);
    expect(loaded.reg.health().unacceptedFiles, "both hashes are in the history").toBe(0);
    expect(readFileSync(join(dir, "groups.json"), "utf8"), "its records were written again without threads").not.toBe(groups);
    expect(JSON.parse(readFileSync(join(dir, "groups.json"), "utf8"))[0].tasks).toBeUndefined();
  });
});

describe("a restore into a flipped folder, and what an older release leaves", () => {
  it("a workspace restore (marker 3 kept, no database, every record whole and unmarked): the JSON wins, as an unflipped folder", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots()));
    writeFileSync(join(dir, "groups.json"), JSON.stringify(ROOM));
    writeFileSync(join(dir, DATA_FORMAT_FILE), JSON.stringify({ format: 3, writtenBy: "0.1.201", writtenAt: "2026-12-08T00:00:00Z" }));
    const state = folderState(dir);
    expect([state.flipped, state.db.kind, state.files.allInline, mayDiscardRows(dir)]).toEqual([false, "missing", true, true]);
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format, "older releases stay out").toBe(3);
  });

  it("…and a crash during the import after it (rows without the backfill mark): still the JSON, and the import starts again", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots()));
    handFlip(dir, { layout: "json", userVersion: 2, stripFiles: false, history: false, generationFile: false });
    const db = new DatabaseSync(registryDbPath(dir));
    db.exec("DELETE FROM registry_meta WHERE key = 'backfill'; DELETE FROM threads WHERE thread_id = 't2'");
    db.close();
    expect([folderState(dir).flipped, mayDiscardRows(dir)]).toEqual([false, true]);
  });

  it("an older release ran on a flipped folder whose marker was lost: the database is untouched, rows win, a thread made there is added, and the marker is written again", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots()));
    writeFileSync(join(dir, "groups.json"), "[]");
    handFlip(dir);
    // What 0.1.198 leaves: one inline thread per bot, the unknown `threadsIn` key kept, a setting changed.
    const rewritten = (JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as Record<string, unknown>[]).map((record, at) => ({
      ...record, ...(at === 0 ? { name: "Renamed on the older release" } : {}), tasks: [{ threadId: at === 0 ? "t-old-release" : "s1", title: "Made on the older release" }], threadId: at === 0 ? "t-old-release" : "s1" }));
    writeFileSync(join(dir, "bots.json"), JSON.stringify(rewritten));
    rmSync(join(dir, DATA_FORMAT_FILE), { force: true });
    expect(folderState(dir).flipped).toBe(true);
    dataFormatAtStart("stamp", dir, "0.1.200");
    expect(readDataFormat(dir)?.format).toBe(3);
    const { bots, reg } = load(dir);
    expect(bots[0]!.name, "settings from the file are kept").toBe("Renamed on the older release");
    expect(titles(bots[0])).toEqual(["Hello", "Second", "Made on the older release"]);
    expect(titles(bots[1]), "a thread that has a row keeps the row").toEqual(["Solo"]);
    expect(reg.health().unacceptedFiles).toBe(1);
  });

  it("bots.json brought back from before a bot was added: the newer bot's rows are kept, never deleted, and counted", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "bots.json"), JSON.stringify(plainBots()));
    writeFileSync(join(dir, "groups.json"), "[]");
    handFlip(dir);
    const older = (JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")) as { id: string }[]).filter((record) => record.id !== "b2");
    writeFileSync(join(dir, "bots.json"), JSON.stringify(older));
    const { bots, reg } = load(dir);
    expect(bots.map((bot) => bot.id)).toEqual(["b1"]);
    expect(reg.health().orphanOwners).toBe(1);
    bots[0]!.name = "Saved afterwards";
    reg.writeBots(bots, true);
    expect(rowsOf(dir).map((row) => row.id), "a save afterwards does not remove them either").toContain("s1");
  });
});
