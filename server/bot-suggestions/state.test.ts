import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openSuggestionState, type DatedRow, type SuggestionRow, type SuggestionState } from "./state.ts";

const empty: SuggestionState = { version: 1, looks: { day: "", count: 0 }, seen: {}, rows: [], dated: [] };
const row = (id: string, more: Partial<SuggestionRow> = {}): SuggestionRow => ({
  id, at: 1, botId: "a", threadId: "a1", messageId: "m", instanceId: "claude", from: [{ botId: "a", threadId: "a1", messageId: "m0" }], kind: "idea", summary: "Quote for Dana", ...more,
});
const dated = (id: string, more: Partial<DatedRow> = {}): DatedRow => ({
  id, instanceId: "claude", from: [{ botId: "a", threadId: "a1", messageId: "m" }], what: "Send the quote", due: "2026-12-28T15:00", dueAt: 5, writes: 0, ...more,
});

describe("the suggestion state", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "suggestions-"));
    file = join(dir, "suggestions.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads back what was written, for this user alone", () => {
    const full: SuggestionState = {
      version: 1, introduced: true, stoppedAt: 3, restartedAt: 4, level: "more", lastLookAt: 2, looks: { day: "2026-12-28", count: 2 }, seen: { claude: 2 },
      rows: [row("s1", { urgent: true, dueAt: 5, outcome: "declined", settledAt: 4 }), row("s2")], dated: [dated("d1", { clash: true, triedAt: 3 })], wakeAt: 6, wokeOn: "2026-12-28",
    };
    const first = openSuggestionState(file);
    expect(first.get()).toEqual(empty);
    first.set(full);
    expect(first.get()).toEqual(full);
    expect(openSuggestionState(file).get()).toEqual(full);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each([
    "{ broken", "[]", '{"version":2}', '{"version":1,"looks":{"day":"","count":0},"seen":{},"rows":[{"id":1}],"dated":[]}',
    JSON.stringify({ ...empty, rows: [row("s1", { at: 1e300 })] }), JSON.stringify({ ...empty, dated: [dated("d1", { dueAt: 1e300 })] }), JSON.stringify({ ...empty, seen: { claude: -1 } }),
  ])("reads %s as empty and leaves it there until something changes", (broken) => {
    writeFileSync(file, broken);
    const state = openSuggestionState(file);
    expect(state.get()).toEqual(empty);
    state.set({ ...state.get() });
    state.forgetBot("a");
    expect(readFileSync(file, "utf8")).toBe(broken);
    state.set({ ...state.get(), introduced: true });
    expect(openSuggestionState(file).get()).toEqual({ ...empty, introduced: true });
  });

  it("forgets a chat or a bot wherever it is named", () => {
    const rows = [row("own"), row("cited", { botId: "maus", threadId: "main", from: [{ botId: "b", threadId: "b1", messageId: "m0" }, { botId: "a", threadId: "a1", messageId: "m0" }] }), row("other", { botId: "b", threadId: "b1", from: [{ botId: "b", threadId: "b1", messageId: "m0" }] })];
    const items = [dated("mine"), dated("theirs", { from: [{ botId: "b", threadId: "b1", messageId: "m" }] })];
    for (const forget of [(state: ReturnType<typeof openSuggestionState>) => state.forgetThread("a1"), (state: ReturnType<typeof openSuggestionState>) => state.forgetBot("a")]) {
      const state = openSuggestionState(file);
      state.set({ ...empty, rows, dated: items });
      forget(state);
      const kept = openSuggestionState(file).get();
      expect(kept.rows.map((one) => one.id)).toEqual(["other"]);
      expect(kept.dated.map((one) => one.id)).toEqual(["theirs"]);
    }
  });

  it("keeps the newest 200 rows and the 20 dated items that come first", () => {
    const state = openSuggestionState(file);
    state.set({ ...empty, rows: Array.from({ length: 201 }, (_, i) => row(`s${i}`, { at: i })), dated: Array.from({ length: 21 }, (_, i) => dated(`d${i}`, { dueAt: 100 - i })) });
    expect(state.get().rows).toHaveLength(200);
    expect(state.get().rows[0]!.id).toBe("s1");
    expect(state.get().dated).toHaveLength(20);
    expect(state.get().dated.some((one) => one.id === "d0")).toBe(false);
  });

  it("writes nothing it has no place for, such as a quote", () => {
    const state = openSuggestionState(file);
    state.set({ ...empty, dated: [{ ...dated("d1"), quotes: [{ chat: 0, text: "a private line" }] } as DatedRow] });
    expect(readFileSync(file, "utf8")).not.toContain("private");
  });

  it("goes on in memory when the disk refuses", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const state = openSuggestionState(join(dir, "missing", "suggestions.json"));
    state.set({ ...empty, rows: [row("s1")] });
    expect(state.get().rows).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).not.toContain("Dana");
    warn.mockRestore();
  });
});
