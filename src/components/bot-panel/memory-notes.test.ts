import { describe, expect, it } from "vitest";

import { memoryNotes, rememberedCount, splitMemoryHead, withMemoryNote, withoutMemoryNote } from "./memory-notes";

const doc = "# Notes\n- Omkar uses Resolve Studio\n* Likes short replies\nplain line\n  - nested one\n";

describe("the notes in MEMORY.md", () => {
  it("are its bullet lines, each with the line it sits on", () => {
    expect(memoryNotes(doc)).toEqual([
      { line: 1, text: "Omkar uses Resolve Studio" }, { line: 2, text: "Likes short replies" }, { line: 4, text: "nested one" },
    ]);
    expect(memoryNotes("")).toEqual([]);
  });

  it("forget one line and leave every other byte alone", () => {
    expect(withoutMemoryNote(doc, 2)).toBe("# Notes\n- Omkar uses Resolve Studio\nplain line\n  - nested one\n");
    expect(withoutMemoryNote(doc, 3), "a line that is not a note is never removed").toBe(doc);
    expect(withoutMemoryNote(doc, 99)).toBe(doc);
  });

  it("add a note as one bullet at the end, on its own line", () => {
    expect(withMemoryNote(doc, "  Prefers the free version ")).toBe(`${doc}- Prefers the free version\n`);
    expect(withMemoryNote("", "First")).toBe("- First\n");
    expect(withMemoryNote("# Notes", "Two\nlines")).toBe("# Notes\n- Two lines\n");
  });
});

describe("the words a memory file starts with", () => {
  const SEEDS = [
    "# Memory\n\nShort durable notes about how I work with my person.\nLonger facts go in memory/<topic>.md, with one line here.\n\n",
    "# Memória\n\nNotas curtas e duradouras. Fatos longos vão em memory/<tópico>.md.\nMais uma linha.\n",
  ];

  it("are kept apart from the notes, in any language, and go back above them", () => {
    for (const seed of SEEDS) {
      expect(splitMemoryHead(seed).notes, seed).toBe("");
      const { head, notes } = splitMemoryHead(`${seed.trimEnd()}\n\n- Likes tea\n`);
      expect(notes).toBe("- Likes tea\n");
      expect(splitMemoryHead(head + notes)).toEqual({ head, notes });
    }
  });

  it("are not counted as something remembered, and a line without a bullet is", () => {
    const doc = (path: string, text: string) => ({ path, text, hash: "h", exists: true });
    expect(rememberedCount([doc("MEMORY.md", SEEDS[0]!)])).toBe(0);
    expect(rememberedCount([doc("MEMORY.md", `${SEEDS[0]}Prefers aisle seats\n- Likes tea\n`), doc("memory/food.md", "# Food\n- Durian\n- Mango\n"), doc("memory/empty.md", "# Empty\n")])).toBe(3);
  });

  it("are never taken for somebody's own heading", () => {
    for (const text of ["", "- Likes tea", "# Travel\n\nPrefers aisle seats\n"]) expect(splitMemoryHead(text)).toEqual({ head: "", notes: text });
  });
});
