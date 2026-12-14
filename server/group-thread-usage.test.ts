import { existsSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupUsageReader, ROOM_USAGE_FILE } from "./group-thread-usage.ts";

vi.mock("node:fs", { spy: true });
let dir: string;
const load = (path: string) => { const reader = new GroupUsageReader(path); reader.refresh(); return reader; };
const row = (at: string, patch = {}) => ({ at, threadId: "room", botId: "one", botName: "One", input: 100, output: 10, cachedInput: 80, costUsd: 0.01, ...patch });
const write = (month: string, rows: unknown[]) => writeFileSync(join(dir, "usage", `${month}.jsonl`), rows.map(item => JSON.stringify(item)).join("\n") + "\n");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-group-usage-")); mkdirSync(join(dir, "usage")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("group thread accounting", () => {
  it("does no disk work during lookups and rereads only changed months", () => {
    write("2026-08", [row("2026-08-02", { input: 75 })]);
    write("2026-09", [row("2026-09-02", { input: 90 })]);
    const reader = load(dir);
    vi.mocked(readFileSync).mockClear(); vi.mocked(readdirSync).mockClear(); vi.mocked(statSync).mockClear();
    for (let i = 0; i < 100; i++) expect(reader.forThread("room")?.input).toBe(165);
    expect(readFileSync).not.toHaveBeenCalled(); expect(readdirSync).not.toHaveBeenCalled(); expect(statSync).not.toHaveBeenCalled();
    const appended = JSON.stringify(row("2026-09-03")) + "\n";
    appendFileSync(join(dir, "usage", "2026-09.jsonl"), appended);
    vi.mocked(readSync).mockClear();
    reader.refresh();
    expect(readFileSync).not.toHaveBeenCalled();
    const read = vi.mocked(readSync).mock.results.reduce((sum, result) => sum + (result.value as number), 0);
    expect(read).toBeLessThanOrEqual(appended.length + 64);
    expect(reader.forThread("room")).toMatchObject({ input: 265, turns: 3, lastTurn: { input: 100 } });
  });

  it("reads nothing while there are no rooms, and everything once there is one", () => {
    write("2026-09", [row("2026-09-02", { input: 90 })]);
    let rooms = false;
    const reader = new GroupUsageReader(dir, () => rooms);
    vi.mocked(readdirSync).mockClear(); vi.mocked(readFileSync).mockClear();
    reader.refresh();
    expect(readdirSync).not.toHaveBeenCalled();
    expect(readFileSync).not.toHaveBeenCalled();
    rooms = true;
    expect(reader.forThread("room")).toMatchObject({ input: 90, turns: 1 });
  });

  it("starts from the saved totals, reading each month only past where it was read, with the totals a whole read gives", () => {
    write("2026-08", [row("2026-08-02", { input: 75 }), row("2026-08-03", { threadId: "other" })]);
    write("2026-09", [row("2026-09-02", { input: 90, cachedInput: undefined })]);
    load(dir);
    expect(existsSync(join(dir, ROOM_USAGE_FILE))).toBe(true);
    appendFileSync(join(dir, "usage", "2026-09.jsonl"), JSON.stringify(row("2026-09-05", { botId: "two", botName: "Two" })) + "\n");
    write("2026-10", [row("2026-10-01")]);
    const whole = new GroupUsageReader(dir);
    rmSync(join(dir, ROOM_USAGE_FILE));
    whole.refresh();
    load(dir);
    vi.mocked(readFileSync).mockClear();
    const started = load(dir);
    expect(vi.mocked(readFileSync).mock.calls.map(([file]) => file)).toEqual([join(dir, ROOM_USAGE_FILE)]);
    for (const thread of ["room", "other"]) expect(started.forThread(thread)).toEqual(whole.forThread(thread));
    expect(started.forThread("room")).toMatchObject({ input: 365, turns: 4, lastSpeaker: { botId: "one" } });
    appendFileSync(join(dir, "usage", "2026-09.jsonl"), JSON.stringify(row("2026-09-06", { input: 1 })) + "\n");
    vi.mocked(readFileSync).mockClear();
    const after = load(dir);
    expect(vi.mocked(readFileSync).mock.calls.map(([file]) => file)).toEqual([join(dir, ROOM_USAGE_FILE)]);
    expect(after.forThread("room")).toMatchObject({ input: 366, turns: 5 });
  });

  it("saves a month's place again after it was read on, at most once per wait", () => {
    vi.useFakeTimers();
    try {
      const file = join(dir, "usage", "2026-09.jsonl");
      const savedOffset = () => (JSON.parse(readFileSync(join(dir, ROOM_USAGE_FILE), "utf8")) as { files: Array<{ name: string; offset: number }> }).files.find((one) => one.name === "2026-09.jsonl")!.offset;
      write("2026-09", [row("2026-09-02", { input: 90 })]);
      const reader = new GroupUsageReader(dir, () => true, 60_000);
      reader.refresh();
      const first = savedOffset();
      expect(first).toBe(statSync(file).size);
      appendFileSync(file, JSON.stringify(row("2026-09-03")) + "\n");
      reader.refresh();
      appendFileSync(file, JSON.stringify(row("2026-09-04")) + "\n");
      reader.refresh();
      expect(savedOffset()).toBe(first);
      vi.advanceTimersByTime(60_000);
      expect(savedOffset()).toBe(statSync(file).size);
      expect(new GroupUsageReader(dir).forThread("room")).toMatchObject({ input: 290, turns: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a month whole when its saved place no longer fits it, and ignores a damaged save", () => {
    write("2026-09", [row("2026-09-02", { input: 90 }), row("2026-09-03", { input: 10 })]);
    load(dir);
    const file = join(dir, "usage", "2026-09.jsonl");
    rmSync(file);
    write("2026-09", [row("2026-09-04", { input: 1 }), row("2026-09-05", { input: 2 }), row("2026-09-06", { input: 3 })]);
    expect(load(dir).forThread("room")).toMatchObject({ input: 6, turns: 3 });
    for (const damaged of ["{", JSON.stringify({ v: 1, files: [{ name: "2026-09.jsonl", ino: 1, offset: 0, tail: "", totals: [["room", { usage: null }]] }] })]) {
      writeFileSync(join(dir, ROOM_USAGE_FILE), damaged);
      expect(load(dir).forThread("room")).toMatchObject({ input: 6, turns: 3 });
    }
  });

  it("keeps the same totals reading on from appends as reading each month whole", () => {
    const file = join(dir, "usage", "2026-09.jsonl");
    const reader = load(dir);
    const same = () => { reader.refresh(); for (const thread of ["room", "other"]) expect(reader.forThread(thread)).toEqual(load(dir).forThread(thread)); };
    const rows = [row("2026-09-01"), row("2026-09-01", { botId: "two", botName: "Two", cachedInput: undefined }), row("2026-09-03", { threadId: "other", costUsd: null }),
      row("2026-09-02", { input: 7 }), row("2026-09-03", { cachedInput: 5 }), row("2026-09-03", { botId: "three", costUsd: 0.5 })];
    writeFileSync(file, "");
    same();
    for (const [index, item] of rows.entries()) {
      const line = JSON.stringify(item);
      if (index % 2) { appendFileSync(file, line.slice(0, 9)); same(); appendFileSync(file, line.slice(9)); same(); appendFileSync(file, "\n"); }
      else appendFileSync(file, `${line}\n`);
      same();
    }
    appendFileSync(file, "{unfinished\n");
    same();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, [...lines.reverse(), JSON.stringify(row("2026-09-04", { input: 900 })), ""].join("\n"));
    same();
    expect(reader.forThread("room")?.input).toBeGreaterThan(900);
  });

  it("combines months and speakers while isolating unrelated threads", () => {
    write("2026-08", [row("2026-08-02"), row("2026-08-01"), row("2026-08-03", { threadId: "private" })]);
    write("2026-09", [row("2026-09-01", { botId: "two", botName: "Two", input: 200, cachedInput: 150 })]);
    const reader = load(dir);
    expect(reader.forThread("room")).toMatchObject({ input: 400, output: 30, cachedInput: 310, costUsd: 0.03, turns: 3, lastSpeaker: { botId: "two", name: "Two" }, lastTurn: { input: 200, output: 10, cachedInput: 150 } });
    expect(reader.forThread("empty")).toBeUndefined();
    expect(load(dir).forThread("room")).toEqual(reader.forThread("room"));
  });

  it("counts a turn the ledger split into one row per model as one turn, with its rows added up", () => {
    write("2026-09", [
      row("2026-09-01", { turnId: "turn-1", input: 7, output: 1 }),
      row("2026-09-02", { turnId: "turn-2", input: 100, output: 10, cachedInput: 80, costUsd: 0.01 }),
      row("2026-09-02", { turnId: "turn-2", input: 50, output: 5, cachedInput: 20, costUsd: 0.005 }),
    ]);
    expect(load(dir).forThread("room")).toMatchObject({
      input: 157, output: 16, turns: 2, costUsd: 0.025,
      lastTurn: { input: 150, output: 15, cachedInput: 100, costUsd: 0.015 },
      lastSpeaker: { botId: "one", name: "One" },
    });
  });

  it("adds the rows of a split turn that arrive after a read on into the same turn", () => {
    const file = join(dir, "usage", "2026-09.jsonl");
    write("2026-09", [row("2026-09-01", { turnId: "turn-1", input: 100, output: 10 })]);
    const reader = load(dir);
    expect(reader.forThread("room")).toMatchObject({ turns: 1, lastTurn: { input: 100, output: 10 } });
    appendFileSync(file, JSON.stringify(row("2026-09-01", { turnId: "turn-1", input: 50, output: 5 })) + "\n");
    reader.refresh();
    expect(reader.forThread("room")).toMatchObject({ turns: 1, lastTurn: { input: 150, output: 15 } });
    expect(reader.forThread("room")).toEqual(load(dir).forThread("room"));
  });

  it("keeps a split turn whole when the clock steps back between turns", () => {
    const file = join(dir, "usage", "2026-09.jsonl");
    write("2026-09", [row("2026-09-01T12:00:00Z", { turnId: "turn-1", input: 7, output: 1 })]);
    const reader = load(dir);
    const later = [row("2026-09-01T11:59:00Z", { turnId: "turn-2", input: 100, output: 10 }), row("2026-09-01T11:59:00Z", { turnId: "turn-2", input: 50, output: 5 })];
    appendFileSync(file, later.map((one) => JSON.stringify(one)).join("\n") + "\n");
    reader.refresh();
    expect(reader.forThread("room")).toMatchObject({ turns: 2, lastTurn: { input: 7, output: 1 } });
    const whole = new GroupUsageReader(dir);
    rmSync(join(dir, ROOM_USAGE_FILE));
    whole.refresh();
    expect(reader.forThread("room")).toEqual(whole.forThread("room"));
  });

  it("adds the rows of a continuing turn to it when the appended read ends on another turn", () => {
    const file = join(dir, "usage", "2026-09.jsonl");
    write("2026-09", [row("2026-09-01T12:00:00.002Z", { turnId: "turn-1", input: 100, output: 10 })]);
    const reader = load(dir);
    const later = [row("2026-09-01T12:00:00.000Z", { turnId: "turn-1", input: 50, output: 5 }), row("2026-09-01T12:00:00.001Z", { turnId: "turn-2", input: 7, output: 1 })];
    appendFileSync(file, later.map((one) => JSON.stringify(one)).join("\n") + "\n");
    reader.refresh();
    expect(reader.forThread("room")).toMatchObject({ input: 157, turns: 2, lastTurn: { input: 150, output: 15 } });
    const whole = new GroupUsageReader(dir);
    rmSync(join(dir, ROOM_USAGE_FILE));
    whole.refresh();
    expect(reader.forThread("room")).toEqual(whole.forThread("room"));
  });

  it("refreshes after appends and truncation and ignores damaged rows", () => {
    write("2026-09", [row("2026-09-01"), null, row("bad"), row("2026-09-02", { input: -1 })]);
    const reader = load(dir);
    const file = join(dir, "usage", "2026-09.jsonl");
    appendFileSync(file, "{unfinished\n");
    expect(reader.forThread("room")?.turns).toBe(1);
    appendFileSync(file, JSON.stringify(row("2026-09-03", { input: 10, cachedInput: 500 })) + "\n");
    reader.refresh();
    expect(reader.forThread("room")).toMatchObject({ input: 110, cachedInput: 90, turns: 2 });
    write("2026-09", [row("2026-09-04")]);
    reader.refresh();
    expect(reader.forThread("room")?.turns).toBe(1);
    rmSync(file);
    reader.refresh();
    expect(reader.forThread("room")).toBeUndefined();
  });

  it("never treats omitted cache information as zero", () => {
    write("2026-09", [row("2026-09-01"), row("2026-09-02", { cachedInput: undefined, costUsd: null }), row("2026-09-03")]);
    const usage = load(dir).forThread("room")!;
    expect(usage.cachedInput).toBeUndefined();
    expect(usage.lastTurn?.cachedInput).toBe(80);
    expect(usage.costUsd).toBe(0.02);
    expect(usage.input).toBe(300);
  });

  it("returns independent snapshots and handles absent ledgers", () => {
    write("2026-09", [row("2026-09-01")]);
    const reader = load(dir);
    reader.forThread("room")!.lastSpeaker!.name = "Changed";
    expect(reader.forThread("room")!.lastSpeaker!.name).toBe("One");
    expect(load(join(dir, "absent")).forThread("room")).toBeUndefined();
  });
});
