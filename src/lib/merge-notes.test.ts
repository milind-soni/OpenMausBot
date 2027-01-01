import { describe, expect, it } from "vitest";

import { mergeNotes } from "./merge-notes";

const text = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join("");

describe("mergeNotes", () => {
  it.each([
    ["adds both sides' new lines", "- a\n", "- a\n- mine\n", "- a\n- bot\n", "- a\n- bot\n- mine\n"],
    ["keeps an edited last line where it was, above the bot's new one", "- a\n- b\n", "- a\n- b2\n", "- a\n- b\n- bot\n", "- a\n- b2\n- bot\n"],
    ["keeps a line gone that either side removed", "- a\n- b\n- c\n", "- b\n- c\n", "- a\n- b\n", "- b\n"],
    ["keeps both versions of a line both rewrote", "- a\n", "- mine\n", "- bot\n", "- bot\n- mine\n"],
    ["keeps a line both added once", "- a\n", "- a\n- x\n", "- a\n- x\n- y\n", "- a\n- x\n- y\n"],
    ["keeps a side's order around a line both added", "- a\n", "- a\n- first\n- x\n", "- a\n- x\n- last\n", "- a\n- first\n- x\n- last\n"],
    ["starts from an empty file", "", "- mine\n", "- bot\n", "- bot\n- mine\n"],
    ["keeps the bot's new line in notes the person cleared", "- a\n", "", "- a\n- bot\n", "- bot\n"],
    ["matches lines of a file with Windows line endings", "- a\r\n- b\r\n", "- a\n- b\n- mine\n", "- a\r\n- b changed\r\n", "- a\n- b changed\n- mine\n"],
  ])("%s", (_name, base, mine, theirs, merged) => {
    expect(mergeNotes(base, mine, theirs).text).toBe(merged);
  });

  it("never loses a line either side wrote, brings back one either side removed, or changes a side's order", () => {
    let seed = 7;
    const roll = (sides: number) => (seed = (seed * 48271) % 2147483647) % sides;
    for (let round = 0; round < 3_000; round += 1) {
      const base = Array.from({ length: roll(6) }, (_, line) => `base ${line}`);
      const edit = (who: string) => [...base, null].flatMap((line, at) => [
        ...(roll(4) === 0 ? [`${who} ${at}`] : []),
        ...(roll(4) === 0 ? [`both ${at}`] : []),
        ...(roll(4) === 0 ? [`${who} again ${at}`] : []),
        ...(line === null || roll(4) === 0 ? [] : [line]),
      ]);
      const mine = edit("mine");
      const theirs = edit("bot");
      const merged = mergeNotes(text(base), text(mine), text(theirs)).text.split("\n").filter(Boolean);
      const gone = base.filter((line) => !mine.includes(line) || !theirs.includes(line));
      expect(new Set(merged)).toEqual(new Set([...mine, ...theirs].filter((line) => !gone.includes(line))));
      expect(merged.filter((line) => line.startsWith("base"))).toEqual(base.filter((line) => !gone.includes(line)));
      for (const side of [mine, theirs]) {
        const rest = side.filter((line) => !gone.includes(line));
        for (const line of merged) if (line === rest[0]) rest.shift();
        expect(rest).toEqual([]);
      }
    }
  });

  it("moves a caret with its line", () => {
    const mine = "- a\n- mine\n";
    const { text: merged, move } = mergeNotes("- a\n", mine, "- first\n- a\n- bot\n");
    expect(merged).toBe("- first\n- a\n- bot\n- mine\n");
    expect(merged.slice(0, move(mine.indexOf("ne\n")))).toBe("- first\n- a\n- bot\n- mi");
    expect(move(mine.length)).toBe(merged.length);
  });
});
