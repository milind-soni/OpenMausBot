import { describe, expect, it } from "vitest";
import { anchorIn, locateQuote, quoteSpans } from "./file-comment.ts";

describe("locateQuote", () => {
  it("matches a quote across Markdown marks and line breaks", () => {
    const source = "Intro\n\n- **Buy** the [laptops](https://x.test) today\n";
    const found = locateQuote(source, "Buy the laptops today", "", "");
    expect(source.slice(found!.start, found!.end)).toBe("Buy** the [laptops](https://x.test) today");
  });

  it("answers at once on markup a backtracking matcher would stall on", () => {
    const source = `* * * * * x\n${"*".repeat(20_000)}`;
    const started = performance.now();
    expect(locateQuote(source, "* * * * * x", "", "")).toMatchObject({ start: 0 });
    expect(locateQuote(`${"a ".repeat(20_000)}b`, "a a a a a a a a c", "", "")).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("finds a copy that overlaps another, by where the selection was", () => {
    expect(locateQuote("a a a", "a a", "a ", "", 2)).toMatchObject({ start: 2, end: 5 });
  });

  it("keeps every word of a long selection, the last one too", () => {
    const quote = `${"a ".repeat(400)}z`;
    expect(anchorIn(`${quote}\n`, quote, "", "")?.anchor).toMatchObject({ start: 0, end: quote.length });
    expect(anchorIn(`${"a ".repeat(400)}y\n`, quote, "", "")).toBeNull();
  });
});

describe("quoteSpans without markup", () => {
  it("matches words with any space between them, or none, as a page draws them", () => {
    expect(quoteSpans("one two\nthree", "one two three", false)).toEqual([{ start: 0, end: 13 }]);
    expect(quoteSpans("onetwo", "one two", false)).toEqual([{ start: 0, end: 6 }]);
  });
});
