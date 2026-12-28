// These tests simulate a bot's file tool with a plain write.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BEFORE_CAP,
  DIFF_CAP,
  JOURNAL_DIR,
  JOURNAL_MAX_BYTES,
  beginMemoryTurn,
  endMemoryTurn,
  forgetBotMemoryJournal,
  flushMemoryJournal,
  journalFile,
  journalMemoryDelete,
  journalMemoryWrite,
  journalTurnWrite,
  readMemoryJournal,
  recordMemoryChange,
  resetMemoryJournalState,
  revertMemoryChange,
  trimMemoryJournal,
  unifiedDiff,
} from "./memory-journal.ts";
import { MEMORY_INDEX, hashMemoryText, readMemoryDoc } from "./memory-store.ts";
import { WORKSPACES_DIR, appendMemoryLog, ensureWorkspace, memoryLogPath, workspaceDir } from "./workspace.ts";
import * as workspace from "./workspace.ts";

let counter = 0;
const freshBot = () => `journal-bot-${process.pid}-${counter++}`;

beforeEach(resetMemoryJournalState);
afterEach(resetMemoryJournalState);

describe("unifiedDiff", () => {
  it("diffs a shared prefix exactly as the full line table does", () => {
    const fullTableOps = (a: string[], b: string[]) => {
      const cols = b.length + 1;
      const table = new Uint32Array((a.length + 1) * cols);
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
        table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1] + 1 : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
      const ops: string[] = [];
      let i = 0;
      let j = 0;
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { ops.push(` ${a[i]}`); i++; j++; }
        else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) ops.push(`-${a[i++]}`);
        else ops.push(`+${b[j++]}`);
      }
      while (i < a.length) ops.push(`-${a[i++]}`);
      while (j < b.length) ops.push(`+${b[j++]}`);
      return ops;
    };
    let seed = 7;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let round = 0; round < 300; round++) {
      const prefix = Array.from({ length: next(6) }, () => "xyz"[next(3)]!);
      const a = [...prefix, ...Array.from({ length: next(6) }, () => "xyz"[next(3)]!)];
      const b = [...prefix, ...Array.from({ length: next(6) }, () => "xyz"[next(3)]!)];
      const body = (diff: string) => diff.split("\n").slice(2).filter((line) => !line.startsWith("@@"));
      const diff = unifiedDiff(a.map((line) => `${line}\n`).join(""), b.map((line) => `${line}\n`).join(""), "MEMORY.md", 1_000_000);
      const expected = fullTableOps(a, b);
      expect({ a, b, ops: body(diff.text) }).toEqual({ a, b, ops: a.join() === b.join() ? [] : expected.filter((_op, index) =>
        expected.slice(Math.max(0, index - 2), index + 3).some((near) => !near.startsWith(" "))) });
      expect(diff.added).toBe(expected.filter((op) => op.startsWith("+")).length);
      expect(diff.removed).toBe(expected.filter((op) => op.startsWith("-")).length);
    }
  });

  it("is empty when nothing changed", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n", "MEMORY.md")).toEqual({ text: "", added: 0, removed: 0, truncated: false });
  });

  it("renders a hunk with two lines of context and counts lines", () => {
    const before = ["one", "two", "three", "four", "five", "six", "seven"].join("\n") + "\n";
    const after = ["one", "two", "three", "FOUR", "five", "six", "seven", "eight"].join("\n") + "\n";
    const diff = unifiedDiff(before, after, "memory/x.md");
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(diff.truncated).toBe(false);
    expect(diff.text.split("\n")).toEqual([
      "--- a/memory/x.md",
      "+++ b/memory/x.md",
      "@@ -2,6 +2,7 @@",
      " two",
      " three",
      "-four",
      "+FOUR",
      " five",
      " six",
      " seven",
      "+eight",
    ]);
  });

  it("splits far-apart changes into separate hunks", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const changed = [...lines];
    changed[2] = "X";
    changed[25] = "Y";
    const diff = unifiedDiff(lines.join("\n"), changed.join("\n"), "MEMORY.md");
    expect(diff.text.match(/^@@/gm)).toHaveLength(2);
    expect(diff.text).toContain("@@ -1,5 +1,5 @@");
    expect(diff.text).toContain("@@ -24,5 +24,5 @@");
  });

  it("anchors a pure insertion into an empty file at line zero", () => {
    expect(unifiedDiff("", "new\n", "MEMORY.md").text).toContain("@@ -0,0 +1,1 @@\n+new");
    expect(unifiedDiff("gone\n", "", "MEMORY.md").text).toContain("@@ -1,1 +0,0 @@\n-gone");
  });

  it("caps the text and says so", () => {
    const before = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    const diff = unifiedDiff(before, "", "MEMORY.md", 500);
    expect(diff.truncated).toBe(true);
    expect(diff.text.length).toBeLessThan(600);
    expect(diff.text.endsWith("… (diff cut here)")).toBe(true);
    expect(diff.removed).toBe(2000);
  });

  it("still counts correctly when the files are too big for an LCS table", () => {
    const a = Array.from({ length: 2500 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 2500 }, (_, i) => `b${i}`).join("\n");
    const diff = unifiedDiff(a, b, "MEMORY.md", DIFF_CAP);
    expect(diff.added).toBe(2500);
    expect(diff.removed).toBe(2500);
  });
});

describe("journalMemoryWrite / readMemoryJournal", () => {
  it.each(["append", "edit"])("shows a small %s after a long journal prefix", async (change) => {
    const bot = freshBot();
    const path = "memory/log/2026-12-07.md";
    const lines = Array.from({ length: 3_000 }, (_, i) => `Journal entry ${i}`);
    const before = `${lines.join("\n")}\n`;
    const changed = change === "append" ? [...lines, "A new observation"] : [...lines.slice(0, -1), "A new observation"];
    const after = `${changed.join("\n")}\n`;
    journalMemoryWrite(bot, path, before, { actor: "person", via: "api" });
    const result = journalMemoryWrite(bot, path, after, { actor: "person", via: "api" });
    await flushMemoryJournal(bot);

    expect(readMemoryDoc(bot, path).text).toBe(after);
    const [row] = readMemoryJournal(bot);
    expect(row?.id).toBe(result.entry?.id);
    expect(row).toMatchObject({ added: 1, removed: change === "append" ? 0 : 1 });
    expect(row?.diff).toContain("+A new observation");
    expect(row?.diff).toContain(" Journal entry 2998");
    expect(row?.diff).not.toContain("Journal entry 0\n");
    expect(row?.diff).not.toContain("diff cut here");
  });

  it("appends one 0600 row outside the workspace, newest first", async () => {
    const bot = freshBot();
    const first = journalMemoryWrite(bot, "memory/a.md", "one\n", { actor: "person", via: "ui" });
    expect(first.entry).toMatchObject({ path: "memory/a.md", kind: "created", actor: "person", via: "ui", beforeHash: null, before: null, added: 1, removed: 0, canRevert: true });
    expect(first.entry?.afterHash).toBe(hashMemoryText("one\n"));
    expect(first.doc.hash).toBe(hashMemoryText("one\n"));
    const second = journalMemoryWrite(bot, "memory/a.md", "one\ntwo\n", { actor: "person", via: "ui", threadId: "thread-1" });
    expect(second.entry).toMatchObject({ kind: "edited", before: "one\n", threadId: "thread-1", added: 1, removed: 0 });
    await flushMemoryJournal(bot);
    const rows = readMemoryJournal(bot, 10);
    expect(rows.map((r) => r.id)).toEqual([second.entry?.id, first.entry?.id]);
    expect(rows[0].diff).toContain("+two");
    const file = journalFile(bot);
    expect(file.startsWith(WORKSPACES_DIR)).toBe(false);
    expect(file.startsWith(JOURNAL_DIR)).toBe(true);
    // Windows has no POSIX mode bits: the write path sets them, the platform reports 0666.
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    // Windows has no POSIX mode bits: the write path sets them, the platform reports 0666.
    if (process.platform !== "win32") expect(statSync(JOURNAL_DIR).mode & 0o777).toBe(0o700);
  });

  it("records nothing when the text did not change", () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/same.md", "x", { actor: "person", via: "ui" });
    expect(journalMemoryWrite(bot, "memory/same.md", "x", { actor: "person", via: "ui" }).entry).toBeNull();
  });

  it("lets the store's refusals through untouched", () => {
    const bot = freshBot();
    const opened = journalMemoryWrite(bot, MEMORY_INDEX, "- a\n", { actor: "person", via: "ui" });
    writeFileSync(join(workspaceDir(bot), "MEMORY.md"), "- a\n- bot\n");
    expect(() => journalMemoryWrite(bot, MEMORY_INDEX, "- mine\n", { actor: "person", via: "ui", expectedHash: opened.doc.hash })).toThrow(/changed since/);
    expect(() => journalMemoryWrite(bot, "../x.md", "", { actor: "person", via: "ui" })).toThrow(/not a memory file/);
  });

  it("journals a delete with the prior text", async () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/gone.md", "bye\n", { actor: "person", via: "ui" });
    const entry = journalMemoryDelete(bot, "memory/gone.md", { actor: "person", via: "ui" });
    expect(entry).toMatchObject({ kind: "deleted", before: "bye\n", afterHash: null, removed: 1 });
    expect(journalMemoryDelete(bot, "memory/gone.md", { actor: "person", via: "ui" })).toBeNull();
  });

  it("caps what it keeps and refuses to promise a revert it cannot make", async () => {
    const bot = freshBot();
    const huge = "x".repeat(BEFORE_CAP + 1);
    const row = recordMemoryChange(bot, { path: "memory/huge.md", actor: "bot", via: "turn", before: huge, after: "small" });
    expect(row?.canRevert).toBe(false);
    expect(row?.before).toBeNull();
    expect(row?.revertUnavailableReason).toMatch(/too large/);
    const secret = recordMemoryChange(bot, {
      path: "memory/keys.md",
      actor: "bot",
      via: "turn",
      before: "token: sk-ant-api03-AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH\n",
      after: "clean\n",
    });
    expect(secret?.canRevert).toBe(false);
    expect(secret?.before).not.toContain("AAAABBBB");
    expect(secret?.diff).not.toContain("AAAABBBB");
    await flushMemoryJournal(bot);
    expect(readFileSync(journalFile(bot), "utf8")).not.toContain("AAAABBBB");
    expect(revertMemoryChange(bot, secret!.id)).toMatchObject({ ok: false, status: 400 });
  });

  it("keeps the journal bounded: the oldest rows go once the file passes its cap", async () => {
    const bot = freshBot();
    for (let i = 0; i < 60; i++) journalMemoryWrite(bot, `memory/${i}.md`, `entry ${i}\n`, { actor: "person", via: "ui" });
    await flushMemoryJournal(bot);
    const before = statSync(journalFile(bot)).size;
    expect(before).toBeGreaterThan(2048);
    expect(trimMemoryJournal(bot, 2048)).toBe(true);
    expect(statSync(journalFile(bot)).size).toBeLessThan(before);
    const rows = readMemoryJournal(bot, 500);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].path).toBe("memory/59.md");
    expect(rows.some((row) => row.path === "memory/0.md")).toBe(false);
    for (const line of readFileSync(journalFile(bot), "utf8").trimEnd().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    if (process.platform !== "win32") expect(statSync(journalFile(bot)).mode & 0o777).toBe(0o600);
  });

  it("keeps the journal bounded when one entry alone is larger than the cap", async () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/huge.md", `${"x".repeat(64_000)}\n`, { actor: "bot", via: "turn" });
    await flushMemoryJournal(bot);
    expect(trimMemoryJournal(bot, 1024)).toBe(true);
    expect(statSync(journalFile(bot)).size).toBe(0);
    journalMemoryWrite(bot, "memory/small.md", "small\n", { actor: "bot", via: "turn" });
    await flushMemoryJournal(bot);
    expect(trimMemoryJournal(bot, 1024)).toBe(false);
    expect(readMemoryJournal(bot, 1)[0].path).toBe("memory/small.md");
  });

  it("leaves a journal under its cap alone after a write", async () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/one.md", "one\n", { actor: "bot", via: "turn" });
    await flushMemoryJournal(bot);
    const before = readFileSync(journalFile(bot), "utf8");
    expect(statSync(journalFile(bot)).size).toBeLessThan(JOURNAL_MAX_BYTES);
    expect(trimMemoryJournal(bot)).toBe(false);
    expect(readFileSync(journalFile(bot), "utf8")).toBe(before);
  });

  it("skips a torn last line rather than failing the read", async () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/a.md", "one", { actor: "person", via: "ui" });
    await flushMemoryJournal(bot);
    writeFileSync(journalFile(bot), '{"id":"torn","at":1,"pa', { flag: "a" });
    expect(readMemoryJournal(bot, 10)).toHaveLength(1);
  });

  it("never throws when the journal cannot be written", async () => {
    const bot = freshBot();
    // an append onto a directory fails on every platform
    mkdirSync(journalFile(bot), { recursive: true });
    expect(() => journalMemoryWrite(bot, "memory/a.md", "one", { actor: "person", via: "ui" })).not.toThrow();
    await expect(flushMemoryJournal(bot)).resolves.toBeUndefined();
    expect(readMemoryDoc(bot, "memory/a.md").text).toBe("one");
    expect(readMemoryJournal(bot, 10)).toEqual([]);
    rmSync(journalFile(bot), { recursive: true, force: true });
  });
});

describe("revertMemoryChange", () => {
  it("restores the earlier text atomically and journals the revert", async () => {
    const bot = freshBot();
    journalMemoryWrite(bot, "memory/y.md", "original\n", { actor: "person", via: "ui" });
    const edit = journalMemoryWrite(bot, "memory/y.md", "agent rewrote this\n", { actor: "bot", via: "turn", threadId: "t1" });
    await flushMemoryJournal(bot);
    const result = revertMemoryChange(bot, edit.entry!.id);
    expect(result.ok).toBe(true);
    expect(readMemoryDoc(bot, "memory/y.md").text).toBe("original\n");
    // Windows has no POSIX mode bits: the write path sets them, the platform reports 0666.
    if (process.platform !== "win32") expect(statSync(join(workspaceDir(bot), "memory", "y.md")).mode & 0o777).toBe(0o600);
    await flushMemoryJournal(bot);
    const [latest] = readMemoryJournal(bot, 1);
    expect(latest).toMatchObject({ actor: "person", via: "revert", before: "agent rewrote this\n", kind: "edited" });
    expect(revertMemoryChange(bot, latest.id).ok).toBe(true);
    expect(readMemoryDoc(bot, "memory/y.md").text).toBe("agent rewrote this\n");
  });

  it("reverts a creation by removing the file, and a deletion by restoring it", async () => {
    const bot = freshBot();
    const created = journalMemoryWrite(bot, "memory/new.md", "fresh\n", { actor: "bot", via: "turn" });
    await flushMemoryJournal(bot);
    expect(revertMemoryChange(bot, created.entry!.id).ok).toBe(true);
    expect(existsSync(join(workspaceDir(bot), "memory", "new.md"))).toBe(false);
    journalMemoryWrite(bot, "memory/keep.md", "keep me\n", { actor: "person", via: "ui" });
    const deleted = journalMemoryDelete(bot, "memory/keep.md", { actor: "bot", via: "turn" });
    await flushMemoryJournal(bot);
    expect(revertMemoryChange(bot, deleted!.id).ok).toBe(true);
    expect(readMemoryDoc(bot, "memory/keep.md").text).toBe("keep me\n");
  });

  it("empties MEMORY.md rather than deleting it when reverting its creation", async () => {
    const bot = freshBot();
    const row = recordMemoryChange(bot, { path: MEMORY_INDEX, actor: "bot", via: "turn", before: null, after: "hello" });
    ensureWorkspace(bot);
    writeFileSync(join(workspaceDir(bot), "MEMORY.md"), "hello");
    await flushMemoryJournal(bot);
    expect(revertMemoryChange(bot, row!.id).ok).toBe(true);
    expect(existsSync(join(workspaceDir(bot), "MEMORY.md"))).toBe(true);
    expect(readMemoryDoc(bot, MEMORY_INDEX).text).toBe("");
  });

  it("answers 404 for an unknown row", () => {
    expect(revertMemoryChange(freshBot(), "nope")).toEqual({ ok: false, status: 404, error: "no such memory change" });
  });
});

describe("turn boundary", () => {
  it("journals what a turn wrote with its file tools, once, as the bot's", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    writeFileSync(join(workspaceDir(bot), "memory", "existing.md"), "was here\n");
    beginMemoryTurn(bot, "thread-a");
    await flushMemoryJournal(bot);
    expect(readMemoryJournal(bot, 10)).toEqual([]);

    writeFileSync(join(workspaceDir(bot), "MEMORY.md"), "- 2026-09-10 · from chat \"Follow-up\" · user prefers short replies\n");
    writeFileSync(join(workspaceDir(bot), "memory", "existing.md"), "was here\nand more\n");
    mkdirSync(join(workspaceDir(bot), "memory", "log"), { recursive: true });
    writeFileSync(join(workspaceDir(bot), "memory", "log", "2026-09-10.md"), "- did a thing\n");
    const rows = endMemoryTurn("thread-a");
    expect(rows.map((r) => [r.path, r.kind, r.actor, r.via, r.threadId])).toEqual([
      [MEMORY_INDEX, "edited", "bot", "turn", "thread-a"],
      ["memory/existing.md", "edited", "bot", "turn", "thread-a"],
      ["memory/log/2026-09-10.md", "created", "bot", "turn", "thread-a"],
    ]);
    expect(endMemoryTurn("thread-a")).toEqual([]);
    beginMemoryTurn(bot, "thread-b");
    expect(endMemoryTurn("thread-b")).toEqual([]);
    await flushMemoryJournal(bot);
    expect(readMemoryJournal(bot, 10)).toHaveLength(3);
  });

  it("attributes an edit made outside the app between turns to the person, via disk", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    beginMemoryTurn(bot, "t1");
    endMemoryTurn("t1");
    writeFileSync(join(workspaceDir(bot), "MEMORY.md"), "edited in Obsidian\n");
    rmSync(join(workspaceDir(bot), "memory"), { recursive: true });
    mkdirSync(join(workspaceDir(bot), "memory"));
    beginMemoryTurn(bot, "t2");
    endMemoryTurn("t2");
    await flushMemoryJournal(bot);
    expect(readMemoryJournal(bot, 10).map((r) => [r.path, r.actor, r.via])).toEqual([[MEMORY_INDEX, "person", "disk"]]);
  });

  it("does not re-journal a person's route write as the bot's when the turn ends", () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    beginMemoryTurn(bot, "t1");
    journalMemoryWrite(bot, MEMORY_INDEX, "- person note\n", { actor: "person", via: "ui" });
    expect(endMemoryTurn("t1")).toEqual([]);
  });

  it("journals a file the turn deleted", () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    writeFileSync(join(workspaceDir(bot), "memory", "doomed.md"), "x\n");
    beginMemoryTurn(bot, "t1");
    rmSync(join(workspaceDir(bot), "memory", "doomed.md"));
    const [row] = endMemoryTurn("t1");
    expect(row).toMatchObject({ path: "memory/doomed.md", kind: "deleted", before: "x\n", actor: "bot" });
  });

  it("diffs every member that spoke on a room thread", () => {
    const a = freshBot();
    const b = freshBot();
    ensureWorkspace(a);
    ensureWorkspace(b);
    beginMemoryTurn(a, "room-1");
    beginMemoryTurn(b, "room-1");
    writeFileSync(join(workspaceDir(a), "MEMORY.md"), "a learned\n");
    writeFileSync(join(workspaceDir(b), "MEMORY.md"), "b learned\n");
    const rows = endMemoryTurn("room-1");
    expect(rows.map((r) => r.botId).sort()).toEqual([a, b].sort());
  });

  it("does not re-read memory files whose size and mtime are unchanged", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    const topic = join(workspaceDir(bot), "memory", "notes.md");
    const logDir = join(workspaceDir(bot), "memory", "log");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(topic, "stable note\n");
    writeFileSync(join(logDir, "2026-09-10.md"), "- stable line\n");
    const read = vi.spyOn(workspace, "readMemoryText");
    try {
      beginMemoryTurn(bot, "t1");
      expect(read).toHaveBeenCalled();
      read.mockClear();
      expect(endMemoryTurn("t1")).toEqual([]);
      beginMemoryTurn(bot, "t2");
      expect(endMemoryTurn("t2")).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      await flushMemoryJournal(bot);
      expect(readMemoryJournal(bot, 10)).toEqual([]);
      forgetBotMemoryJournal(bot);
      beginMemoryTurn(bot, "t3");
      expect(read).toHaveBeenCalled();
      expect(endMemoryTurn("t3")).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("keeps a changed file it cannot read, instead of journaling it as deleted", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    const topic = join(workspaceDir(bot), "memory", "locked.md");
    writeFileSync(topic, "first\n");
    beginMemoryTurn(bot, "t1");
    expect(endMemoryTurn("t1")).toEqual([]);
    writeFileSync(topic, "first and second\n");
    const read = vi.spyOn(workspace, "readMemoryText").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    try {
      beginMemoryTurn(bot, "t2");
      expect(endMemoryTurn("t2")).toEqual([]);
    } finally {
      read.mockRestore();
    }
    beginMemoryTurn(bot, "t3");
    expect(endMemoryTurn("t3")).toEqual([]);
    await flushMemoryJournal(bot);
    expect(readMemoryJournal(bot, 10).map((row) => [row.path, row.kind, row.actor])).toEqual([["memory/locked.md", "edited", "person"]]);
  });

  it("journals the daily-log line a settled turn leaves as that turn's, so the next turn never credits the person", async () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    const now = new Date(2026, 9, 13, 9, 30);
    const path = memoryLogPath(now);
    for (const threadId of ["chat-1", "room-1"]) {
      beginMemoryTurn(bot, threadId);
      endMemoryTurn(threadId);
      const result = journalTurnWrite(bot, path, threadId, () => appendMemoryLog(bot, `turn on ${threadId}`, { now, source: threadId === "room-1" ? 'room "Launch"' : 'chat "Plan"' }));
      expect(result).toMatchObject({ ok: true, file: path });
    }
    beginMemoryTurn(bot, "chat-2");
    expect(endMemoryTurn("chat-2")).toEqual([]);
    await flushMemoryJournal(bot);
    const rows = readMemoryJournal(bot, 10).filter((row) => row.path === path);
    expect(rows.map((row) => [row.actor, row.via, row.threadId, row.kind]).sort()).toEqual([
      ["bot", "turn", "chat-1", "created"],
      ["bot", "turn", "room-1", "edited"],
    ]);
    expect(readMemoryJournal(bot, 10).some((row) => row.actor === "person")).toBe(false);
  });

  it("hands back the write's own result when the journal cannot read the file", () => {
    expect(journalTurnWrite("bad/id", "memory/log/2026-10-13.md", "t1", () => "written")).toBe("written");
  });

  it("never throws when a workspace vanished mid-turn", () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    beginMemoryTurn(bot, "t1");
    rmSync(workspaceDir(bot), { recursive: true, force: true });
    expect(() => endMemoryTurn("t1")).not.toThrow();
    expect(() => beginMemoryTurn("bad/id", "t2")).not.toThrow();
  });
});

describe("a version larger than memory files may be", () => {
  const LOG = "memory/log/2026-12-08.md";
  const over = `- ${"x".repeat(1_000)}\n`.repeat(270);

  const seed = () => {
    const bot = freshBot();
    ensureWorkspace(bot);
    mkdirSync(join(workspaceDir(bot), "memory", "log"), { recursive: true });
    writeFileSync(join(workspaceDir(bot), LOG), over);
    return bot;
  };

  it("is not offered for Undo after a trim", () => {
    const bot = seed();
    const { entry } = journalMemoryWrite(bot, LOG, over.slice(over.indexOf("\n") + 1), { actor: "person", via: "ui" });

    expect(entry).toMatchObject({ canRevert: false, revertUnavailableReason: expect.stringContaining("size limit") });
  });

  it("does not take Undo away from an earlier change", async () => {
    const bot = seed();
    const grown = `${over}- one more\n`;
    writeFileSync(join(workspaceDir(bot), LOG), grown);
    const earlier = recordMemoryChange(bot, { path: LOG, actor: "bot", via: "turn", before: over, after: grown })!;
    const trimmed = grown.slice(grown.indexOf("\n") + 1);
    journalMemoryWrite(bot, LOG, trimmed, { actor: "person", via: "ui" });
    await flushMemoryJournal(bot);

    expect(revertMemoryChange(bot, earlier.id)).toMatchObject({ ok: true });
    expect(readMemoryDoc(bot, LOG).text).toBe(trimmed.replace("- one more\n", ""));
  });

  it("is still offered for Undo after lines were only added", () => {
    const bot = seed();
    const entry = recordMemoryChange(bot, { path: LOG, actor: "bot", via: "turn", before: over, after: `${over}- one more\n` });

    expect(entry).toMatchObject({ canRevert: true });
  });

  it("is not offered for Undo when a file that cannot be trimmed past the limit grew", () => {
    const bot = freshBot();
    const entry = recordMemoryChange(bot, { path: MEMORY_INDEX, actor: "upkeep", via: "tidy", before: over, after: `${over}- one more\n` });

    expect(entry).toMatchObject({ canRevert: false, before: null });
  });

  it("is not offered for Undo after a delete", () => {
    const bot = seed();
    expect(journalMemoryDelete(bot, LOG, { actor: "person", via: "ui" })).toMatchObject({ canRevert: false });
  });
});
