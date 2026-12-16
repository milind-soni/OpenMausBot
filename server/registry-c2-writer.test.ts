// The flipped registry's writing side (docs/design/threads-in-sqlite.md, section 4 (c2), "writing a flipped folder"):
// a thread change writes rows and leaves bots.json alone; a record change commits rows first, then renames the file,
// and a failure at any step leaves memory, rows and file agreeing. The reading side is registry-c2-reader.test.ts.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registryDbPath } from "./registry-db.ts";
import { flippedFaults } from "./registry-flipped-io.ts";
import { FlippedRegistry } from "./registry-flipped.ts";
import { generationFaults, readGenerationFile } from "./registry-generation.ts";
import { flushLaterSaves } from "./save-batch.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { metaOf, plainBots, rowsOf, seedFlipped, tombstonesOf } from "./testing/flipped-folder.ts";
import { installRegistryFaults, registryFaults } from "./testing/registry-faults.ts";

const dirs: string[] = [], open: FlippedRegistry[] = [], logs: string[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-writer-")); dirs.push(dir); return dir; };
const BOT = (id: string) => ({ kind: "bot", id }) as const;
const ROOM = (id: string) => ({ kind: "group", id }) as const;
const roomSeed = () => [{ id: "room", name: "Room", threadId: "r1", memberIds: ["b1"], tasks: [{ threadId: "r1", title: "Room thread" }] }];

/** A registry on `dir` with its lists loaded, as the Store holds them. `checks: false` is production's behaviour. */
function session(dir: string, checks = true) {
  const reg = new FlippedRegistry(undefined, { dataDir: dir, log: (line) => logs.push(line), checks });
  open.push(reg);
  const state = { bots: reg.loadBots(), groups: reg.loadGroups() };
  const save = () => reg.writeBots(state.bots, true), saveGroups = () => reg.writeGroups(state.groups);
  const thread = (botId: string, threadId: string) => state.bots.find((bot) => bot.id === botId)!.tasks!.find((task) => task.threadId === threadId)!;
  /** A thread change the way the Store makes it: named, then saved. */
  const patch = (botId: string, threadId: string, change: (task: BotRecord["tasks"] extends (infer T)[] | undefined ? T : never) => void) => {
    change(thread(botId, threadId));
    reg.upsertThread(BOT(botId), threadId, "now", save);
  };
  return { reg, state, save, saveGroups, thread, patch };
}
const reload = (dir: string) => session(dir).state;
const botsFile = (dir: string) => readFileSync(join(dir, "bots.json"), "utf8");
const records = (dir: string, file = "bots") => JSON.parse(readFileSync(join(dir, `${file}.json`), "utf8")) as Record<string, unknown>[];
const titleOf = (dir: string, id: string) => rowsOf(dir).find((row) => row.id === id)?.record.title;
const generationOf = (dir: string) => Number(metaOf(dir, "generation"));

afterEach(() => {
  flushLaterSaves();
  Object.assign(flippedFaults, { failCommit: null, failRename: null, failAccept: false, failCompensate: false, afterCommit: null, afterRename: null });
  generationFaults.fail = null;
  for (const one of open.splice(0)) one.close();
  logs.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("a thread change writes rows and leaves bots.json alone", () => {
  it("six saves in a row never rewrite the file, each is one commit, and the generation rises by one each", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { reg, patch } = session(dir);
    const before = botsFile(dir), inode = statSync(join(dir, "bots.json")).ino, start = generationOf(dir);
    for (let i = 1; i <= 6; i++) {
      patch("b1", i % 2 ? "t1" : "t2", (task) => { task.title = `Title ${i}`; });
      expect(botsFile(dir), `save ${i}`).toBe(before);
      expect(generationOf(dir)).toBe(start + i);
    }
    expect(statSync(join(dir, "bots.json")).ino).toBe(inode);
    expect(reg.health().commits).toBe(6);
    expect([titleOf(dir, "t1"), titleOf(dir, "t2")]).toEqual(["Title 5", "Title 6"]);
    expect(readGenerationFile(dir)).toEqual({ database: "db-test-1", generation: start + 6 });
    expect(metaOf(dir, "undo"), "a row-only commit needs no undo").toBeUndefined();
  });

  it("a change made in place and named (every message write does this) goes with the next save, as a row", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { reg, thread, patch } = session(dir);
    const before = botsFile(dir);
    thread("b1", "t2").updatedAt = 4242;
    reg.changedInPlace(BOT("b1"), "t2");
    patch("b1", "t1", (task) => { task.title = "Saved"; });
    expect(botsFile(dir)).toBe(before);
    expect(rowsOf(dir).find((row) => row.id === "t2")?.record.updatedAt).toBe(4242);
  });

  it("what a bot's record copies from its active thread is not in the file, so a turn's cursor does not rewrite it", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, patch, save } = session(dir);
    Object.assign(state.bots[0]!, { resumeCursors: { claude: "c1" }, rewound: true, pinnedMessageId: "m1", unread: true });
    save();
    const before = botsFile(dir);
    for (const key of ["resumeCursors", "rewound", "pinnedMessageId", "unread", "busy", "activity", "tasks"]) expect(before, key).not.toContain(`"${key}"`);
    state.bots[0]!.resumeCursors = { claude: "c2" };
    state.bots[0]!.unread = false;
    patch("b1", "t1", (task) => { task.resumeCursors = { claude: "c2" }; task.unread = false; });
    expect(botsFile(dir)).toBe(before);
    expect(reload(dir).bots[0]!.tasks![0]!.resumeCursors).toEqual({ claude: "c2" });
  });

  it("a named save serializes the named thread and nothing else, however many threads the bot has", () => {
    const dir = makeDir();
    const bots = plainBots();
    bots[0]!.tasks = Array.from({ length: 400 }, (_, i) => ({ threadId: `t${i}`, title: `T${i}`, createdAt: i, resumeCursors: {}, unread: false }));
    bots[0]!.threadId = "t0";
    seedFlipped(dir, { bots });
    const { patch, save } = session(dir, false);
    save(); // the first save after a load looks at everything
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      patch("b1", "t7", (task) => { task.title = "Renamed"; });
      const threads = stringify.mock.calls.filter(([value]) => typeof (value as { threadId?: unknown } | null)?.threadId === "string" && !("name" in (value as object)));
      expect(threads.map(([value]) => (value as { threadId: string }).threadId)).toEqual(["t7"]);
    } finally {
      stringify.mockRestore();
    }
    expect(titleOf(dir, "t7")).toBe("Renamed");
  });

  it("deleting one thread of a bot with hundreds, or a new thread in front of them, serializes no other thread", () => {
    const dir = makeDir();
    const bots = plainBots();
    bots[0]!.tasks = Array.from({ length: 400 }, (_, i) => ({ threadId: `t${i}`, title: `T${i}`, createdAt: i, resumeCursors: {}, unread: false }));
    bots[0]!.threadId = "t0";
    seedFlipped(dir, { bots });
    const { state, save, reg } = session(dir, false);
    save();
    const serializedThreads = (run: () => void): string[] => {
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        run();
        return stringify.mock.calls.filter(([value]) => typeof (value as { threadId?: unknown } | null)?.threadId === "string" && !("name" in (value as object))).map(([value]) => (value as { threadId: string }).threadId);
      } finally {
        stringify.mockRestore();
      }
    };
    const bot = state.bots[0]!;
    expect(serializedThreads(() => {
      bot.tasks = bot.tasks!.filter((task) => task.threadId !== "t200");
      reg.deleteThreads(BOT("b1"), ["t200"], save);
    })).toEqual([]);
    expect(serializedThreads(() => {
      bot.tasks = bot.tasks!.filter((task) => !["t10", "t11", "t12"].includes(task.threadId));
      reg.deleteThreads(BOT("b1"), ["t10", "t11", "t12"], save);
    })).toEqual([]);
    expect(serializedThreads(() => {
      bot.tasks = [{ threadId: "t-new", title: "New", createdAt: 1, updatedAt: 1 } as never, ...bot.tasks!];
      reg.upsertThreads(BOT("b1"), ["t-new"], "now", save);
    })).toEqual(["t-new"]);
    expect(rowsOf(dir).filter((row) => row.deleted).map((row) => row.id).sort()).toEqual(["t10", "t11", "t12", "t200"]);
    const loaded = reload(dir).bots[0]!.tasks!.map((task) => task.threadId);
    expect(loaded).toEqual(["t-new", ...Array.from({ length: 400 }, (_, i) => `t${i}`).filter((id) => !["t10", "t11", "t12", "t200"].includes(id))]);
  });

  it("a change no save named: a test fails on it, and in production the whole pass writes it and counts it", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const checked = session(dir);
    checked.save();
    checked.thread("b1", "t2").title = "Changed without a name";
    expect(() => checked.patch("b1", "t1", (task) => { task.title = "Named"; })).toThrow(/left out a change to b1\/t2/);
    checked.reg.close();
    open.length = 0;

    const { reg, save, thread, patch } = session(dir, false);
    save();
    thread("b1", "t2").title = "Changed without a name";
    patch("b1", "t1", (task) => { task.title = "Named" + "!"; });
    expect(titleOf(dir, "t2")).toBe("Second");
    reg.runWholePass();
    expect(titleOf(dir, "t2")).toBe("Changed without a name");
    expect(reg.health().repaired).toBe(1);
  });

  it("a new thread, a re-ordered list and a thread moved to another bot keep the list order, and nothing is marked deleted", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    const [b1, b2] = state.bots as [BotRecord, BotRecord];
    b1.tasks = [{ threadId: "t0", title: "Newest", createdAt: 1, updatedAt: 1 } as never, ...b1.tasks!];
    reg.upsertThreads(BOT("b1"), ["t0"], "now", save);
    expect(reload(dir).bots[0]!.tasks!.map((task) => task.threadId)).toEqual(["t0", "t1", "t2"]);
    const moved = b1.tasks.pop()!;
    b2.tasks = [...b2.tasks!, moved];
    b1.tasks = [...b1.tasks].reverse();
    save();
    const after = reload(dir).bots;
    expect(after[0]!.tasks!.map((task) => task.threadId)).toEqual(["t1", "t0"]);
    expect(after[1]!.tasks!.map((task) => task.threadId)).toEqual(["s1", "t2"]);
    expect(rowsOf(dir).filter((row) => row.deleted)).toEqual([]);
  });
});

describe("a record change: one commit with the pending hash and the undo, the rename, then the accepting commit", () => {
  it("writes the file once with the commit's generation, accepts its hash and deletes the undo; later thread saves leave it alone", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, patch, reg } = session(dir);
    state.bots[0]!.name = "Nova Renamed";
    reg.upsertThreads(BOT("b1"), [], "now", () => reg.writeBots(state.bots, true));
    const written = botsFile(dir), generation = generationOf(dir);
    expect(records(dir).map((record) => [record.name, (record.threadsIn as { generation: number }).generation])).toEqual([["Nova Renamed", generation], ["Sol", generation]]);
    expect(JSON.parse(metaOf(dir, "history.bots")!).at(-1).state).toBe("accepted");
    expect(metaOf(dir, "undo")).toBeUndefined();
    if (process.platform !== "win32") expect(statSync(join(dir, "bots.json")).mode & 0o777).toBe(0o600);
    for (let i = 0; i < 4; i++) patch("b1", "t1", (task) => { task.title = `After ${i}`; });
    expect(botsFile(dir)).toBe(written);
    expect(reload(dir).bots[0]!.name).toBe("Nova Renamed");
  });

  it("a failed rename is undone by the compensating commit and throws; the generation never goes down", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    save();
    const before = botsFile(dir), start = generationOf(dir);
    state.bots[0]!.name = "Never saved";
    state.bots[0]!.tasks![0]!.title = "Never saved either";
    flippedFaults.failRename = "bots";
    expect(save).toThrow(/rename failure/);
    expect(reg.health().jsonWriteFailures).toBe(1);
    expect(botsFile(dir)).toBe(before);
    expect(titleOf(dir, "t1")).toBe("Hello");
    expect(generationOf(dir), "the commit and its undo each raised it").toBe(start + 2);
    expect(readGenerationFile(dir)!.generation).toBe(start + 2);
    expect(metaOf(dir, "undo")).toBeUndefined();
    expect(JSON.parse(metaOf(dir, "history.bots")!).every((entry: { state: string }) => entry.state === "accepted")).toBe(true);
    expect(reload(dir).bots[0]!.name, "and the folder still loads, with no stop").toBe("Nova");
  });

  it("when the compensating commit fails too, the undo stays committed and the next start applies it", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    state.bots[0]!.name = "Lost";
    state.bots[0]!.tasks![0]!.title = "Lost";
    flippedFaults.failRename = "bots";
    flippedFaults.failCompensate = true;
    expect(save).toThrow();
    expect(metaOf(dir, "undo")).toBeDefined();
    expect(titleOf(dir, "t1"), "the rows run ahead until it is settled").toBe("Lost");
    reg.close();
    const after = reload(dir).bots[0]!;
    expect([after.name, after.tasks![0]!.title]).toEqual(["Nova", "Hello"]);
    expect(metaOf(dir, "undo")).toBeUndefined();
  });

  it("…or the next save of the same process applies it first, before its own commit", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, patch } = session(dir);
    state.bots[0]!.name = "Lost";
    flippedFaults.failRename = "bots";
    flippedFaults.failCompensate = true;
    expect(save).toThrow();
    state.bots[0]!.name = "Nova"; // commitRegistryChange puts memory back
    patch("b2", "s1", (task) => { task.title = "A later save"; });
    expect(metaOf(dir, "undo")).toBeUndefined();
    const after = reload(dir).bots;
    expect([after[0]!.name, after[1]!.tasks![0]!.title]).toEqual(["Nova", "A later save"]);
  });

  it("a rename that worked whose accepting commit failed: accepted before the next commit, or at the next start", () => {
    for (const how of ["next save", "restart"] as const) {
      const dir = makeDir();
      seedFlipped(dir);
      const { state, save, patch, reg } = session(dir);
      state.bots[0]!.name = "Committed";
      flippedFaults.failAccept = true;
      save();
      expect(metaOf(dir, "undo"), how).toBeDefined();
      if (how === "next save") patch("b1", "t1", (task) => { task.title = "And on"; });
      else reg.close();
      const after = reload(dir).bots[0]!;
      expect(after.name).toBe("Committed");
      expect(metaOf(dir, "undo")).toBeUndefined();
      expect(JSON.parse(metaOf(dir, "history.bots")!).at(-1).state).toBe("accepted");
    }
  });

  it("a write that fails after its rename took effect stands: the file is the new one, so the save is accepted", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save } = session(dir);
    const uninstall = installRegistryFaults();
    try {
      state.bots[0]!.name = "Renamed, then the fault";
      registryFaults.armed = "renamed";
      save();
    } finally {
      uninstall();
    }
    expect(records(dir)[0]!.name).toBe("Renamed, then the fault");
    expect(metaOf(dir, "undo")).toBeUndefined();
    expect(reload(dir).bots[0]!.name).toBe("Renamed, then the fault");
  });

  it("a pass that changes a bot and a room is one commit with one undo for both files", () => {
    const dir = makeDir();
    seedFlipped(dir, { groups: roomSeed() });
    const { state, save, saveGroups, reg } = session(dir);
    save(); saveGroups();
    const commits = reg.health().commits;
    let undo: { files: { file: string }[] } | undefined;
    flippedFaults.afterCommit = () => { undo = JSON.parse(metaOf(dir, "undo")!); };
    reg.batch(() => {
      state.bots[0]!.name = "Both";
      reg.upsertThreads(BOT("b1"), [], "pass", save);
      state.groups[0]!.name = "Both rooms";
      reg.upsertThreads(ROOM("room"), [], "pass", saveGroups);
    });
    expect(reg.health().commits - commits).toBe(1);
    expect(undo?.files.map((entry) => entry.file)).toEqual(["bots", "groups"]);
    expect([records(dir)[0]!.name, records(dir, "groups")[0]!.name]).toEqual(["Both", "Both rooms"]);
    expect(metaOf(dir, "undo")).toBeUndefined();
  });

  it("…and when its second rename fails, the first file is written back and the rows are put back", () => {
    const dir = makeDir();
    seedFlipped(dir, { groups: roomSeed() });
    const { state, save, saveGroups, reg } = session(dir);
    save(); saveGroups();
    const before = [botsFile(dir), readFileSync(join(dir, "groups.json"), "utf8")];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      flippedFaults.failRename = "groups";
      reg.batch(() => {
        state.bots[0]!.name = "Half";
        state.bots[0]!.tasks![0]!.title = "Half";
        reg.upsertThreads(BOT("b1"), ["t1"], "pass", save);
        state.groups[0]!.name = "Half";
        reg.upsertThreads(ROOM("room"), [], "pass", saveGroups);
      });
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
    expect([records(dir)[0]!.name, records(dir, "groups")[0]!.name]).toEqual(["Nova", "Room"]);
    expect(titleOf(dir, "t1")).toBe("Hello");
    expect(metaOf(dir, "undo")).toBeUndefined();
    expect(before.length).toBe(2);
    const after = reload(dir);
    expect([after.bots[0]!.name, (after.groups[0] as GroupRecord).name]).toEqual(["Nova", "Room"]);
  });
});

describe("deleting", () => {
  it("a deleted thread keeps its row, marked deleted, and is not loaded; bots.json is untouched when it was not the active one", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    save();
    const before = botsFile(dir);
    state.bots[0]!.tasks = state.bots[0]!.tasks!.filter((task) => task.threadId !== "t2");
    reg.deleteThreads(BOT("b1"), ["t2"], save);
    expect(botsFile(dir)).toBe(before);
    const row = rowsOf(dir).find((one) => one.id === "t2")!;
    expect([row.deleted, row.record.title, typeof row.record.deletedAt]).toEqual([true, "Second", "number"]);
    expect(reg.health().rows).toBe(2);
    expect(reload(dir).bots[0]!.tasks!.map((task) => task.threadId)).toEqual(["t1"]);
  });

  it("deleting the active thread, then the old bots.json comes back (a power cut undid the rename): no stop", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    save();
    const old = botsFile(dir);
    state.bots[0]!.tasks = state.bots[0]!.tasks!.filter((task) => task.threadId !== "t1");
    state.bots[0]!.threadId = "t2";
    reg.deleteThreads(BOT("b1"), ["t1"], save);
    expect(records(dir)[0]!.threadId).toBe("t2");
    reg.close();
    writeFileSync(join(dir, "bots.json"), old);
    const after = reload(dir).bots[0]!;
    expect([after.threadId, after.tasks!.map((task) => task.threadId)]).toEqual(["t2", ["t2"]]);
  });

  it("a deleted bot's rows go under its tombstone in the same commit; a failed rename brings the bot back with its threads", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, reg } = session(dir);
    const without = state.bots.filter((bot) => bot.id !== "b2");
    flippedFaults.failRename = "bots";
    expect(() => reg.deleteOwner(BOT("b2"), () => reg.writeBots(without, false))).toThrow();
    expect(tombstonesOf(dir)).toEqual([]);
    expect(rowsOf(dir).map((row) => row.id)).toEqual(["t1", "t2", "s1"]);

    reg.deleteOwner(BOT("b2"), () => reg.writeBots(without, false));
    expect(tombstonesOf(dir)).toEqual(["bot:b2"]);
    expect(rowsOf(dir).map((row) => row.id)).toEqual(["t1", "t2"]);
    expect(reload(dir).bots.map((bot) => bot.id)).toEqual(["b1"]);
  });

  it("a deleted bot whose rename a crash undid stays deleted, and a bot made again under its id is shown", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const first = session(dir);
    first.save();
    const old = botsFile(dir);
    first.reg.deleteOwner(BOT("b2"), () => first.reg.writeBots(first.state.bots.filter((bot) => bot.id !== "b2"), false));
    first.reg.close();
    writeFileSync(join(dir, "bots.json"), old);
    const second = session(dir);
    expect(second.state.bots.map((bot) => bot.id), "the tombstone holds it deleted").toEqual(["b1"]);
    const again = [...second.state.bots, { id: "b2", name: "Sol again", threadId: "n1", tasks: [{ threadId: "n1", title: "New" }] } as unknown as BotRecord];
    second.reg.writeBots(again, false);
    expect(tombstonesOf(dir)).toEqual([]);
    expect(reload(dir).bots.map((bot) => [bot.id, bot.tasks!.length])).toEqual([["b1", 2], ["b2", 1]]);
  });

  it("a bot that leaves the list without a person deleting it keeps its rows, which are counted and wait", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, reg } = session(dir);
    reg.writeBots(state.bots.filter((bot) => bot.id !== "b2"), false);
    expect(rowsOf(dir).map((row) => row.id)).toContain("s1");
    expect(tombstonesOf(dir)).toEqual([]);
    expect(reg.health().orphanOwners).toBe(1);
    expect(logs.join("\n")).toMatch(/left the list without being deleted/);
  });
});

describe("failures that are not a rename", () => {
  it("a full disk at the commit throws, changes nothing, and the next save writes the change", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { patch, save } = session(dir);
    save();
    const start = generationOf(dir);
    flippedFaults.failCommit = 13;
    expect(() => patch("b1", "t1", (task) => { task.title = "Kept in memory"; })).toThrow(/disk is full/);
    expect([titleOf(dir, "t1"), generationOf(dir)]).toEqual(["Hello", start]);
    patch("b1", "t2", (task) => { task.title = "Second save"; });
    expect([titleOf(dir, "t1"), titleOf(dir, "t2")]).toEqual(["Kept in memory", "Second save"]);
  });

  it("a second opener holding the write lock: the save throws without a long wait and nothing is changed", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { patch, save } = session(dir);
    save();
    const holder = new DatabaseSync(registryDbPath(dir));
    holder.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    try {
      expect(() => patch("b1", "t1", (task) => { task.title = "Blocked"; })).toThrow(/locked/);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(performance.now() - started, "5 seconds was the bug; the timeout is a quarter of a second").toBeLessThan(3000);
    expect(titleOf(dir, "t1")).toBe("Hello");
    patch("b1", "t2", (task) => { task.title = "After the lock"; });
    expect([titleOf(dir, "t1"), titleOf(dir, "t2")]).toEqual(["Blocked", "After the lock"]);
  });

  it("registry.generation cannot be written: a thread save still succeeds and does not fail after its commit", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    save();
    generationFaults.fail = "all";
    state.bots[0]!.tasks = state.bots[0]!.tasks!.filter((task) => task.threadId !== "t2");
    reg.deleteThreads(BOT("b1"), ["t2"], save);
    expect(reg.health().generationWriteFailures).toBeGreaterThan(0);
    generationFaults.fail = null;
    reg.close();
    expect(reload(dir).bots[0]!.tasks!.map((task) => task.threadId), "memory and the restart agree: the delete happened").toEqual(["t1"]);
  });

  it("a permission change must leave synced evidence: when that write fails the change is put back and the save throws", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { patch, save, reg, thread } = session(dir);
    save();
    generationFaults.fail = "synced";
    patch("b1", "t1", (task) => { task.title = "A title is not a permission"; });
    expect(titleOf(dir, "t1")).toBe("A title is not a permission");
    expect(() => patch("b1", "t1", (task) => { (task as { approvalMode?: string }).approvalMode = "auto"; })).toThrow(/could not be recorded durably/);
    expect(rowsOf(dir).find((row) => row.id === "t1")!.record.approvalMode).toBeUndefined();
    delete (thread("b1", "t1") as { approvalMode?: string }).approvalMode; // commitRegistryChange puts memory back
    generationFaults.fail = null;
    reg.close();
    expect((reload(dir).bots[0]!.tasks![0] as { approvalMode?: string }).approvalMode).toBeUndefined();
  });

  it("a new thread without any permission field needs no synced evidence, so it saves when that write cannot be made", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { state, save, reg } = session(dir);
    save();
    generationFaults.fail = "synced";
    state.bots[0]!.tasks = [{ threadId: "t-plain", title: "Plain", createdAt: 1, updatedAt: 1 } as never, ...state.bots[0]!.tasks!];
    reg.upsertThreads(BOT("b1"), ["t-plain"], "now", save);
    expect(titleOf(dir, "t-plain")).toBe("Plain");
    state.bots[0]!.tasks = [{ threadId: "t-open", title: "Open", approvalMode: "auto", createdAt: 1, updatedAt: 1 } as never, ...state.bots[0]!.tasks!];
    expect(() => reg.upsertThreads(BOT("b1"), ["t-open"], "now", save), "one that starts with a permission does").toThrow(/could not be recorded durably/);
    expect(rowsOf(dir).map((row) => row.id)).not.toContain("t-open");
    state.bots[0]!.tasks = state.bots[0]!.tasks.filter((task) => task.threadId !== "t-open");
    generationFaults.fail = null;
    reg.close();
    expect(reload(dir).bots[0]!.tasks!.map((task) => task.threadId)).toEqual(["t-plain", "t1", "t2"]);
  });

  it("the log is checkpointed on a timer and at close, never inside a save; a save after a close opens the database again", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const { reg, patch, save } = session(dir);
    save();
    const internals = reg as unknown as { checkpointTimer: { hasRef(): boolean } | null; lastCommitAt: number };
    expect(internals.checkpointTimer?.hasRef(), "the idle timer never keeps the process alive").toBe(false);
    for (let i = 0; i < 5; i++) patch("b1", "t1", (task) => { task.title = String(i).repeat(300_000); });
    const wal = () => statSync(`${registryDbPath(dir)}-wal`).size;
    expect(wal(), "automatic checkpoints are off").toBeGreaterThan(1024 * 1024);
    expect(reg.health().checkpoints).toBe(0);
    reg.checkpoint(false);
    expect(reg.health().checkpoints, "not within a second of a commit").toBe(0);
    internals.lastCommitAt = 0;
    reg.checkpoint(false);
    expect(reg.health().checkpoints).toBe(1);
    reg.close();
    expect(internals.checkpointTimer).toBeNull();
    patch("b1", "t2", (task) => { task.title = "After the maintenance close"; });
    expect(titleOf(dir, "t2")).toBe("After the maintenance close");
  });
});
