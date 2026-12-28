import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  beginMemoryTurn,
  endMemoryTurn,
  flushMemoryJournal,
  journalMemoryDelete,
  journalMemoryWrite,
  journalTurnWrite,
  readMemoryJournal,
  resetMemoryJournalState,
  revertMemoryChange,
  undoOnto,
} from "./memory-journal.ts";
import { MEMORY_INDEX, readMemoryDoc } from "./memory-store.ts";
import { appendMemoryLog, ensureWorkspace, memoryLogPath, workspaceDir } from "./workspace.ts";

let counter = 0;
const freshBot = () => `undo-bot-${process.pid}-${counter++}`;
beforeEach(resetMemoryJournalState);
afterEach(resetMemoryJournalState);

const TOPIC = "memory/t.md";
const by = { actor: "person" as const, via: "ui" };
const write = (bot: string, text: string, path = TOPIC) => journalMemoryWrite(bot, path, text, by).entry!;
const read = (bot: string, path = TOPIC) => readMemoryDoc(bot, path);
const disk = (bot: string, path: string, text: string) => writeFileSync(join(workspaceDir(bot), path), text);
const undo = async (bot: string, id: string) => {
  await flushMemoryJournal(bot);
  return revertMemoryChange(bot, id);
};

const turnLine = (bot: string, minute: number, text: string) => {
  const now = new Date(2026, 11, 13, 9, minute);
  const path = memoryLogPath(now);
  journalTurnWrite(bot, path, "th", () => appendMemoryLog(bot, text, { now }));
  return path;
};
const newestRow = async (bot: string) => {
  await flushMemoryJournal(bot);
  return readMemoryJournal(bot, 1)[0]!;
};
const bodies = (text: string) => text.split("\n").filter(Boolean).map((line) => line.split(" · ").at(-1));

describe("later appends to a daily log", () => {
  it("undoes one turn line and keeps the later ones", async () => {
    const bot = freshBot();
    const path = turnLine(bot, 1, "one");
    turnLine(bot, 2, "two");
    const two = await newestRow(bot);
    turnLine(bot, 3, "three");
    turnLine(bot, 4, "four");
    expect((await undo(bot, two.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["one", "three", "four"]);
  });

  it("undoes a person's deletion of the last line, restoring it ahead of the newer lines", async () => {
    const bot = freshBot();
    const path = turnLine(bot, 1, "one");
    turnLine(bot, 2, "two");
    const removed = write(bot, read(bot, path).text.split("\n")[0] + "\n", path);
    turnLine(bot, 3, "three");
    expect((await undo(bot, removed.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["one", "two", "three"]);
  });

  it("works while a turn has appended lines that are not journaled yet", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    const path = turnLine(bot, 1, "one");
    turnLine(bot, 2, "two");
    const two = await newestRow(bot);
    beginMemoryTurn(bot, "running");
    appendMemoryLog(bot, "mid-turn", { now: new Date(2026, 11, 13, 9, 5) });
    expect((await undo(bot, two.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["one", "mid-turn"]);
  });

  it("works after a restart when later turns journaled the chain", async () => {
    const bot = freshBot();
    const path = turnLine(bot, 1, "one");
    turnLine(bot, 2, "two");
    const two = await newestRow(bot);
    turnLine(bot, 3, "three");
    resetMemoryJournalState();
    expect((await undo(bot, two.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["one", "three"]);
  });
});

describe("later edits elsewhere and on the same lines", () => {
  it("keeps a later edit elsewhere", async () => {
    const bot = freshBot();
    write(bot, "a\nb\nc\nd\ne\n");
    const row = write(bot, "a\nB\nc\nd\ne\n");
    write(bot, "a\nB\nc\nd\nE\nf\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\nb\nc\nd\nE\nf\n");
  });

  it("keeps a later edit of the line next to it", async () => {
    const bot = freshBot();
    write(bot, "a\nb\n");
    const row = write(bot, "a\nb\nc\n");
    write(bot, "a\nB\nc\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\nB\n");
  });

  it("refuses and writes nothing when the same line was edited later", async () => {
    const bot = freshBot();
    write(bot, "a\nb\nc\n");
    const row = write(bot, "a\nB\nc\n");
    write(bot, "a\nB!\nc\n");
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
    expect(read(bot).text).toBe("a\nB!\nc\n");
  });

  it("refuses when a multi-line change was only partly edited later", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nx\ny\nz\n");
    write(bot, "a\nx\nY\nz\n");
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
  });

  it("refuses when the file was deleted later", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    journalMemoryDelete(bot, TOPIC, by);
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("deleted later") });
  });

  it("works when the diff was too long to keep", async () => {
    const bot = freshBot();
    write(bot, "head\n");
    const big = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n");
    const row = write(bot, `head\n${big}\n`);
    expect(row.diff).toContain("diff cut here");
    write(bot, `head\n${big}\ntail\n`);
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("head\ntail\n");
  });
});

describe("a moved line", () => {
  it("is not brought back after a later change deleted it", async () => {
    const bot = freshBot();
    write(bot, "a\nb\nc\n");
    const moved = write(bot, "b\nc\na\n");
    write(bot, "b\nc\n");
    expect(await undo(bot, moved.id)).toMatchObject({ ok: false, status: 409, errorKey: "serverError.memory.undoChangedAgain" });
    expect(read(bot).text).toBe("b\nc\n");
  });

  it("goes back to its place when nothing touched it since", async () => {
    const bot = freshBot();
    write(bot, "a\nb\nc\n");
    const moved = write(bot, "b\nc\na\n");
    write(bot, "b\nc\na\nd\n");
    expect((await undo(bot, moved.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\nb\nc\nd\n");
  });
});

describe("half an undo", () => {
  it("refuses when a later change moved one of the added lines", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "b\na\nc\n");
    write(bot, "a\nb\nc\n");
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409, errorKey: "serverError.memory.undoChangedAgain" });
    expect(read(bot).text).toBe("a\nb\nc\n");
  });

  it("removes only one of two identical lines", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nx\n");
    write(bot, "a\nx\nx\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\nx\n");
  });
});

describe("a line that is already back", () => {
  const back = { ok: false, status: 409, errorKey: "serverError.memory.undoAlreadyBack", error: expect.stringContaining("already back") };

  it("refuses to restore a removed line that was added again elsewhere", async () => {
    const bot = freshBot();
    write(bot, "a\nx\nb\n");
    const row = write(bot, "a\nb\n");
    write(bot, "a\nb\nx\n");
    expect(await undo(bot, row.id)).toMatchObject(back);
    expect(read(bot).text).toBe("a\nb\nx\n");
  });

  it("refuses when only one of several removed lines is back", async () => {
    const bot = freshBot();
    write(bot, "a\nx\ny\nb\n");
    const row = write(bot, "a\nb\n");
    write(bot, "a\nb\ny\n");
    expect(await undo(bot, row.id)).toMatchObject(back);
    expect(read(bot).text).toBe("a\nb\ny\n");
  });

  it("refuses to restore a rewritten line whose old wording was added again", async () => {
    const bot = freshBot();
    write(bot, "a\nb\nc\n");
    const row = write(bot, "a\nB\nc\n");
    write(bot, "a\nB\nc\nb\n");
    expect(await undo(bot, row.id)).toMatchObject(back);
    expect(read(bot).text).toBe("a\nB\nc\nb\n");
  });

  it("does not count blank lines", async () => {
    const bot = freshBot();
    write(bot, "a\n\nx\nb\n");
    const row = write(bot, "a\nb\n");
    write(bot, "a\nb\n\nc\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\n\nx\nb\n\nc\n");
  });
});

describe("created and deleted", () => {
  it("removes an untouched created file", async () => {
    const bot = freshBot();
    const row = write(bot, "a\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).exists).toBe(false);
  });

  it("undoing 'created' keeps lines added since", async () => {
    const bot = freshBot();
    const path = turnLine(bot, 1, "one");
    const created = await newestRow(bot);
    expect(created.kind).toBe("created");
    turnLine(bot, 2, "two");
    expect((await undo(bot, created.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["two"]);
  });

  it("restores a deleted file", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = journalMemoryDelete(bot, TOPIC, by)!;
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\n");
  });

  it("restoring a deleted log keeps what was written into the new one", async () => {
    const bot = freshBot();
    const path = turnLine(bot, 1, "one");
    const gone = journalMemoryDelete(bot, path, by)!;
    turnLine(bot, 2, "two");
    expect((await undo(bot, gone.id)).ok).toBe(true);
    expect(bodies(read(bot, path).text)).toEqual(["one", "two"]);
    expect(await undo(bot, gone.id)).toMatchObject({ ok: false, status: 409 });
    expect(bodies(read(bot, path).text)).toEqual(["one", "two"]);
  });

  it("empties MEMORY.md and never deletes it", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    disk(bot, MEMORY_INDEX, "");
    const row = write(bot, "a\n", MEMORY_INDEX);
    write(bot, "a\nb\n", MEMORY_INDEX);
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot, MEMORY_INDEX)).toMatchObject({ exists: true, text: "b\n" });
  });
});

describe("redacted text", () => {
  const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789abcdefghij";

  it("still refuses a row whose earlier version was hidden", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    disk(bot, TOPIC, `key ${secret}\n`);
    const row = write(bot, "clean\n");
    expect(row.canRevert).toBe(false);
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 400 });
  });

  it("masks a secret a bot wrote later when the undo saves the file", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    disk(bot, TOPIC, `a\nb\nkey ${secret}\n`);
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(read(bot).text).not.toContain(secret);
    expect(read(bot).text.split("\n")[1]).toContain("key ");
  });
});

describe("repeated undo and redo", () => {
  it("toggles through undo of the undo, keeping later lines", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    write(bot, "a\nb\nc\n");
    let next = row.id;
    for (const expected of ["a\nc\n", "a\nb\nc\n", "a\nc\n", "a\nb\nc\n"]) {
      const result = await undo(bot, next);
      expect(result.ok).toBe(true);
      expect(read(bot).text).toBe(expected);
      if (result.ok) next = result.entry!.id;
    }
  });

  it("pressing Undo twice on the same append writes nothing the second time", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    write(bot, "a\nb\nc\n");
    await undo(bot, row.id);
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
    expect(read(bot).text).toBe("a\nc\n");
  });

  it("pressing Undo twice on a removal does not restore the line twice", async () => {
    const bot = freshBot();
    write(bot, "a\nx\n");
    const row = write(bot, "a\n");
    write(bot, "a\ny\n");
    expect((await undo(bot, row.id)).ok).toBe(true);
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
    expect(read(bot).text).toBe("a\nx\ny\n");
  });

  it("pressing Undo twice on a rewrite after later appends changes nothing", async () => {
    const bot = freshBot();
    write(bot, "a\nb\n");
    const row = write(bot, "a\nB\n");
    write(bot, "a\nB\nc\n");
    await undo(bot, row.id);
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
    expect(read(bot).text).toBe("a\nb\nc\n");
  });
});

describe("known limits (asserting what happens today)", () => {
  it("cannot separate a change after an unrecorded disk edit and a later person save", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    disk(bot, TOPIC, "a\nb\nobsidian\n");
    write(bot, "a\nb\nobsidian\nui\n");
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("can no longer be separated") });
  });

  it("cannot separate after a restart and an unrecorded disk edit", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    const row = write(bot, "a\nb\n");
    await flushMemoryJournal(bot);
    resetMemoryJournalState();
    disk(bot, TOPIC, "a\nb\nobsidian\n");
    expect(await undo(bot, row.id)).toMatchObject({ ok: false, status: 409 });
  });

  it("says nothing is left when a later change only moved the added line", () => {
    expect(undoOnto("a\nb\nc\n", "a\nNEW\nb\nc\n", "a\nb\nc\nNEW\n")).toBe("a\nb\nc\nNEW\n");
  });

  it("undoes a whole turn row, not one line of it", async () => {
    const bot = freshBot();
    write(bot, "a\n");
    beginMemoryTurn(bot, "t");
    disk(bot, TOPIC, "a\nwanted\nunwanted\n");
    const [row] = endMemoryTurn("t");
    expect((await undo(bot, row!.id)).ok).toBe(true);
    expect(read(bot).text).toBe("a\n");
  });
});

describe("lines that only give a file its shape", () => {
  it("does not take a later separator or code fence for the removed text coming back", async () => {
    for (const shape of ["---", "```"]) {
      const bot = freshBot();
      write(bot, `a\n${shape}\nold\n`);
      const removed = write(bot, "a\n");
      write(bot, `a\nx\n${shape}\ny\n`);
      expect((await undo(bot, removed.id)).ok, shape).toBe(true);
      expect(read(bot).text, shape).toContain("old");
      expect(read(bot).text, shape).toContain("y");
    }
  });

  it("puts a restored line back under its own heading when a later change only moved a blank line", async () => {
    const bot = freshBot();
    write(bot, "## Work\n- a\n## Home\n\n- cat\n", MEMORY_INDEX);
    const removed = write(bot, "## Work\n- a\n## Home\n\n", MEMORY_INDEX);
    write(bot, "## Work\n- a\n\n## Home\n", MEMORY_INDEX);
    expect((await undo(bot, removed.id)).ok).toBe(true);
    expect(read(bot, MEMORY_INDEX).text).toBe("## Work\n- a\n\n## Home\n- cat\n");
  });
});

describe("a restored line whose place has moved", () => {
  const SECTIONS = "## Work\n- a\n## Home\n- cat\n";
  const refused = { ok: false, status: 409, errorKey: "serverError.memory.undoChangedAgain" };

  it.each([
    ["the heading above it moved", SECTIONS, "## Work\n- a\n## Home\n", "## Home\n## Work\n- a\n"],
    ["the heading above it was deleted", SECTIONS, "## Work\n- a\n## Home\n", "## Work\n- a\n"],
    ["its section moved", "# A\n- one\n- two\n# B\n- x\n", "# A\n- one\n# B\n- x\n", "# B\n- x\n# A\n- one\n"],
    ["a new heading came between", "## Home\n\n- cat\n", "## Home\n\n", "## Home\n## Other\n\n"],
  ])("refuses when %s", async (_why, original, removed, later) => {
    const bot = freshBot();
    write(bot, original);
    const row = write(bot, removed);
    write(bot, later);
    expect(await undo(bot, row.id)).toMatchObject(refused);
    expect(read(bot).text).toBe(later);
  });

  it("does not bring back a blank line that was deleted later", async () => {
    const bot = freshBot();
    write(bot, "a\n\nb\n");
    const row = write(bot, "\na\nb\n");
    write(bot, "a\nb\n");
    expect(await undo(bot, row.id)).toMatchObject(refused);
    expect(read(bot).text).toBe("a\nb\n");
  });

  it("copes with a file of very many lines", () => {
    const many = "\n".repeat(150_000);
    expect(undoOnto(many, `${many}added\n`, `${many}added\ntail\n`)).toBe(`${many}tail\n`);
  });
});

describe("restoring into the right section", () => {
  it("refuses when the line above moved up past the heading", () => {
    expect(undoOnto("## Home\n- cat\n## Work\n- a\n- b\n", "## Home\n- cat\n## Work\n- a\n", "## Home\n- cat\n- a\n## Work\n"))
      .toMatchObject({ refused: "serverError.memory.undoChangedAgain" });
  });

  it("keeps a newer line under a heading that had only moved", () => {
    expect(undoOnto("## H1\n- item\n## H3\n", "## H1\n## H3\n- item\n", "## H1\n## H3\n- item\n- new\n"))
      .toBe("## H1\n- item\n## H3\n- new\n");
  });

  it.each([
    [
      "in the middle",
      "## A\n- a\n## B\n- b\n## C\n- c\n", "## A\n- a\n## C\n- c\n", "## A\n- a\n- new\n## C\n- c\n",
      "## A\n- a\n- new\n## B\n- b\n## C\n- c\n",
    ],
    ["at the end", "## A\n- a\n## B\n- b\n", "## A\n- a\n", "## A\n- a\n- new\n", "## A\n- a\n- new\n## B\n- b\n"],
    ["at the top, keeping the title first", "# Log\n- a\n", "- a\n", "- a\n- new\n", "# Log\n- a\n- new\n"],
  ])("restores a removed section without taking over newer lines %s", (_where, before, after, current, expected) => {
    expect(undoOnto(before, after, current)).toBe(expected);
  });

  it.each([
    [
      "the line above was ticked off",
      "## Work\n- a\n- b\n## Home\n- cat\n", "## Work\n- a\n## Home\n- cat\n", "## Work\n- a (done)\n## Home\n- cat\n",
      "## Work\n- a (done)\n- b\n## Home\n- cat\n",
    ],
    [
      "a line was added above it",
      "## Work\n- a\n\n## Home\n- cat\n", "## Work\n- a\n\n## Home\n", "## Work\n- a\n- new\n\n## Home\n",
      "## Work\n- a\n- new\n\n## Home\n- cat\n",
    ],
    ["a removed blank line was put back", "## Work\n\n- a\n- b\n", "## Work\n- a\n", "## Work\n\n- a\n", "## Work\n\n- a\n- b\n"],
    [
      "a new section followed a blank line",
      "## W\n- a\n- b\n## H\n- c\n\n", "## W\n- a\n## H\n- c\n\n", "## W\n- a\n## H\n- c\n\n\n## New\n- z\n",
      "## W\n- a\n- b\n## H\n- c\n\n\n## New\n- z\n",
    ],
  ])("still undoes when %s", (_why, before, after, current, expected) => {
    expect(undoOnto(before, after, current)).toBe(expected);
  });
});
