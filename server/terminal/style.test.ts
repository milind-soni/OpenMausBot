import { describe, expect, it } from "vitest";

import { Screen } from "../testing/screen.ts";
import { clip, encode, fit, hang, lineText, lineWidth, linkTarget, span, wrap, type Line } from "./style.ts";

const SAMPLES: Line[] = [
  [span("The quick brown fox jumps over the lazy dog", { bold: true }), span(" and "), span("rests", { fg: "red" })],
  [span("日本語のテキストは空白なしで続く。"), span("mixed 👩‍👩‍👧 family")],
  [span("https://example.com/a/very/long/path-with-dashes/and?query=1")],
  [span("a".repeat(70))],
  [span("")],
];

describe("terminal lines", () => {
  it("wraps every line inside its columns and loses only the spaces it broke at", () => {
    for (const line of SAMPLES) {
      for (const columns of [2, 5, 13, 40, 200]) {
        const rows = wrap(line, columns);
        for (const row of rows) expect(lineWidth(row)).toBeLessThanOrEqual(columns);
        expect(rows.map(lineText).join("").replace(/ /g, "")).toBe(lineText(line).replace(/ /g, ""));
      }
    }
  });

  it("breaks at a space, after a slash or hyphen inside a word, and between wide characters", () => {
    const rows = (text: string, columns: number) => wrap([span(text)], columns).map(lineText);
    expect(rows("one two three", 8)).toEqual(["one two", "three"]);
    expect(rows("notes/meetings/May.txt", 16)).toEqual(["notes/meetings/", "May.txt"]);
    expect(rows("run --dry-run now", 11)).toEqual(["run --dry-", "run now"]);
    expect(rows("日本語テキスト", 6)).toEqual(["日本語", "テキス", "ト"]);
    expect(hang([span("- ")], [span("  ")], [span("one two three")], 9).map(lineText)).toEqual(["- one two", "  three"]);
  });

  it("clips to the columns with an ellipsis, and fits by filling", () => {
    expect(lineText(clip([span("Quarterly report")], 9))).toBe("Quarterl…");
    expect(lineText(clip([span("日本語テキスト")], 6))).toBe("日本…");
    expect(lineText(fit([span("abc")], 5))).toBe("abc  ");
    expect(clip([span("abc")], 0)).toEqual([]);
  });

  it("writes colours as deep as the terminal shows them, and none without colour", () => {
    const line: Line = [span("hi", { fg: 0x377fe6, bold: true }), span(" there", { fg: "red" })];
    expect(encode(line, 24)).toBe("\u001b[1;38;2;55;127;230mhi\u001b[0m\u001b[31m there\u001b[0m");
    expect(encode(line, 8)).toBe("\u001b[1;38;5;68mhi\u001b[0m\u001b[31m there\u001b[0m");
    expect(encode(line, 4)).toBe("\u001b[1;94mhi\u001b[0m\u001b[31m there\u001b[0m");
    expect(encode(line, 1)).toBe("\u001b[1mhi\u001b[0m there");
  });

  it("links only to a web or mail address, and never lets one end the sequence", () => {
    expect(linkTarget("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "https://a.b/\u001b\\x", "https://a.b/ü", "https://a b", "https://[", "https://good.example:x@evil.example", "https://good.example@evil.example"]) expect(linkTarget(bad)).toBeUndefined();
    const screen = new Screen(20, 2);
    screen.write(encode([span("docs", { link: "https://example.com" }), span(" plain"), span("bad", { link: "javascript:1" })], 24));
    expect([screen.linkAt(0, 0), screen.linkAt(0, 5), screen.linkAt(0, 11)]).toEqual(["https://example.com", "", ""]);
  });
});
