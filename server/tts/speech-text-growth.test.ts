// Tool names and whole replies pass through here on the server's only thread: a pattern whose work grew with the square
// of the text froze it for seconds, and the health check and every app connection failed with it.
import { describe, expect, it, vi } from "vitest";

import { expectLinearGrowth } from "../testing/growth.ts";
import { narrateTool, speakable, toUtterances } from "./speech-text.ts";

const fill = (unit: string) => (size: number) => unit.repeat(Math.ceil(size / unit.length));

describe("narrateTool on a long command", () => {
  it.each([
    ["folders with no file name", fill("ab/")],
    ["one long word", fill("a")],
    ["base64url", fill("aGVsbG8td29ybGQ_")],
  ])("takes time in proportion to it: %s", (_name, make) => {
    expectLinearGrowth(narrateTool, make, 3_000);
  });

  it("reads the whole path before it cuts the name", () => {
    expect(narrateTool(`${"deep/".repeat(2_000)}deploy.sh now`)).toBe("running deploy.sh now");
    expect(narrateTool(`run ${"deep/".repeat(2_000)}deploy.sh and then something much longer`)).toBe("running run deploy.sh and then something much lo");
    expect(narrateTool(`${"deep/".repeat(2_000)}deploy`)).toBe(`running ${"deep/".repeat(8)}`);
  });

  it("reads no further than the part it says", () => {
    const exec = vi.spyOn(RegExp.prototype, "exec");
    try {
      narrateTool("word ".repeat(10_000));
      expect(exec.mock.calls.length).toBeLessThan(100);
    } finally {
      exec.mockRestore();
    }
  });
});

describe("speakable on a long reply", () => {
  it.each([
    ["folders with no file name", fill("ab/"), 3_000],
    ["code fences on one line", fill("```a"), 8_000],
    ["tilde fences on one line", fill("~~~a"), 8_000],
    ["angle destinations never closed", fill("[a](<b)"), 10_000],
    ["only the inner parentheses close", fill("[a](b(c)"), 10_000],
    ["unfinished titles before more links", fill('[a](b "notes) [c](doc) '), 10_000],
    ["images never closed", fill("!["), 3_000],
    ["image addresses never closed", fill("![a]("), 10_000],
    ["brackets never closed", fill("["), 3_000],
    ["link addresses never closed", fill("[a]("), 10_000],
    ["link signs never closed", fill("<http://"), 10_000],
    ["blank lines", (size: number) => `a${"\n".repeat(size)}b`, 100],
    ["quote marks", fill(">"), 2_000],
  ])("takes time in proportion to it: %s", (_name, make, size) => {
    expectLinearGrowth(speakable, make, size);
  });

  // Each of these starts lines that one pattern reads across, with nothing for the others to stop at.
  it.each([
    ["a table rule", "|"],
    ["a table row", "| a | b"],
    ["a list", "-a"],
    ["a numbered list", "1a"],
    ["a quote", "a > b"],
    ["a divider", "--a"],
  ])("takes time in proportion to the blank lines before %s", (_name, line) => {
    expectLinearGrowth(speakable, (size) => `a${"\n".repeat(size)}${line}`, 3_000);
  });

  it("splits long text without spaces in time proportional to it", () => {
    expectLinearGrowth((text) => toUtterances(text), fill("日本語の文章を読み上げます"), 10_000);
  });
});

describe("what the patterns leave alone", () => {
  it.each([
    ["a/b.ts/c", "b.ts/c"],
    ["a//b/c.ts", "a//c.ts"],
    ["/Users/me/x.json", "/x.json"],
    ["@scope/pkg/index.mjs", "index.mjs"],
    ["app/a.b/c", "a.b/c"],
    ["app/file.toolongext", "app/file.toolongext"],
    ["app/x.ts@2/y", "x.ts@2/y"],
    ["app/lib/", "app/lib/"],
    ["app/.env and a/.x.ts", "app/.env and.x.ts"],
    ["![a](b", "![a](b"],
    ["[a] [b](c) [d", "[a] b [d"],
    ["[[a](b)", "[a"],
    ["<http://a <http://b>", "< a link a link"],
    ["a ``` b", "a ``` b"],
    ["|x\n\n  - y", "|x. y"],
    ["|\n|-\n| a | b |\n\n\nc", "a, b. c"],
  ])("speaks %j as %j", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });
});
