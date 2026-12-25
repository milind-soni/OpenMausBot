import { describe, expect, it } from "vitest";

import { oneLineOf, plainLines, textWidth, visible } from "./text.ts";

describe("terminal text", () => {
  it("lets nothing through that moves the cursor, recolours the screen or reorders the words", () => {
    expect(visible("\u001b[2J\u001b]0;owned\u0007rm -rf /\u009b31m\r\n")).toBe("[2J]0;ownedrm -rf /31m");
    expect(visible("rm \u202egpj.exe\u202c \u2066x\u2069")).toBe("rm gpj.exe x");
    expect(visible("Zoë 日本 👩‍👩‍👧 ✓")).toBe("Zoë 日本 👩‍👩‍👧 ✓");
  });

  it("reads someone else's text as lines, whole escape sequences gone and tabs as spaces", () => {
    expect(plainLines("\u001b[31mred\u001b[0m\r\na\tb\n日\tc")).toEqual(["red", "a   b", "日  c"]);
    expect(oneLineOf("  one\n\ttwo   three ")).toBe("one two three");
  });

  it("counts the columns a glyph takes, not its characters", () => {
    expect(["abc", "é", "日本", "👩‍👩‍👧", "🇮🇳", "✓", ""].map(textWidth)).toEqual([3, 1, 4, 2, 2, 1, 0]);
  });
});
