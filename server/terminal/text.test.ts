import { describe, expect, it } from "vitest";

import { oneLineOf, plainLines, spelledOut, textWidth, visible } from "./text.ts";

describe("terminal text", () => {
  it("lets nothing through that moves the cursor, recolours the screen or reorders the words", () => {
    expect(visible("\u001b[2J\u001b]0;owned\u0007rm -rf /\u009b31m\r\n")).toBe("[2J]0;ownedrm -rf /31m");
    expect(visible("rm \u202egpj.exe\u202c \u2066x\u2069")).toBe("rm gpj.exe x");
    expect(visible("Zoë 日本 👩‍👩‍👧 ✓")).toBe("Zoë 日本 👩‍👩‍👧 ✓");
  });

  it("reads someone else's text as lines, whole escape sequences gone and tabs as spaces", () => {
    expect(plainLines("\u001b[31mred\u001b[0m\r\na\tb\n日\tc")).toEqual(["red", "a   b", "日  c"]);
    expect(plainLines("\u001b]8;;https://a.b/x_(y)+z\u0007docs\u001b]8;;\u0007 \u009d0;title\u009cend")).toEqual(["docs end"]);
    expect(oneLineOf("  one\n\ttwo   three ")).toBe("one two three");
    expect(plainLines("a\u2028b\u0085c")).toEqual(["a", "b", "c"]);
  });

  it("leaves no sequence behind that taking another one out has put together", () => {
    const nested = ["\u001b\u001b[0m]52;c;SEFDS0VE\u0007", "\u001b\u001b[0m]2;owned\u001b\u001b[0m\\", "\u001b\u001b[0m[2J", "\u009b\u001b[0m2J", "\u0007\u0008\u007f", "\u202erm\u202c"];
    for (const text of nested) {
      expect(plainLines(`Hi ${text} there`).filter((line) => visible(line) !== line), JSON.stringify(text)).toEqual([]);
      expect(visible(oneLineOf(`Hi ${text} there`)), JSON.stringify(text)).toBe(oneLineOf(`Hi ${text} there`));
    }
    expect(oneLineOf(`Hi ${nested[0]} there`)).toBe("Hi ]52;c;SEFDS0VE there");
  });

  it("writes out what would hide in a text, so nobody agrees to words they cannot see", () => {
    expect(spelledOut("echo ok \u001b[8m; rm -rf ~\u001b[0m")).toBe("echo ok \\u001b[8m; rm -rf ~\\u001b[0m");
    expect(spelledOut("ls\r\nrm x\ry \u202egpj.exe a\u200bb \u2028c \u{e0041}")).toBe("ls\nrm x\\u000dy \\u202egpj.exe a\\u200bb \\u2028c \\u{e0041}");
    expect(spelledOut("a\tb\nZo\u00eb \u65e5\u672c \u{1f469}\u200d\u{1f467}")).toBe("a\tb\nZo\u00eb \u65e5\u672c \u{1f469}\u200d\u{1f467}");
  });

  it("counts the columns a glyph takes, not its characters", () => {
    expect(["abc", "é", "日本", "👩‍👩‍👧", "🇮🇳", "✓", ""].map(textWidth)).toEqual([3, 1, 4, 2, 2, 1, 0]);
  });
});
