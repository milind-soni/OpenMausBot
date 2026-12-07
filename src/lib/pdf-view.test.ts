import { describe, expect, it } from "vitest";
import { findInPage, fitToWidth, foldCase, pageAt, pageLinks, pagesInView, pageTops, usablePageSize, type PdfMatch } from "./pdf-view";

describe("foldCase", () => {
  it("maps a match in the folded text back to the same characters, where lower-casing changes a length", () => {
    const text = "İ cat";
    const { folded, origin } = foldCase(text);
    const found: PdfMatch[] = [];
    findInPage(folded, "cat", 1, found, 10);
    expect(text.slice(origin[found[0]!.start], origin[found[0]!.end])).toBe("cat");
  });
});

describe("findInPage", () => {
  it("stops at the cap however many times the text repeats", () => {
    const found: PdfMatch[] = [];
    findInPage("ab".repeat(200_000), "ab", 1, found, 1000);
    expect(found).toHaveLength(1000);
    expect(found[999]).toEqual({ page: 1, start: 1998, end: 2000 });
  });
});

describe("pagesInView", () => {
  it("names only the pages near the view of a very long document", () => {
    const tops = pageTops(new Float64Array(50_000).fill(1000), 1, 0);
    expect(pagesInView(1_000_000, 800, tops, 800)).toEqual({ current: 1001, first: 1000, last: 1002 });
    expect(pagesInView(0, 800, pageTops([1000, 1000, 1000], 1, 0), 800)).toEqual({ current: 1, first: 1, last: 2 });
  });
});

describe("pageTops", () => {
  it("starts each page below the one before it whatever their sizes, so mixed pages never overlap", () => {
    const tops = pageTops([792, 612, 1684, 792], 1, 12);
    expect(Array.from(tops)).toEqual([0, 804, 1428, 3124, 3928]);
    expect(pageAt(tops, 803)).toBe(1);
    expect(pageAt(tops, 804)).toBe(2);
    expect(pageAt(tops, 2000)).toBe(3);
    expect(pageAt(tops, 99_999)).toBe(4);
    expect(pageAt(tops, -50)).toBe(1);
  });

  it("scales every page by the same zoom", () => {
    expect(Array.from(pageTops([100, 200], 1.5, 10))).toEqual([0, 160, 470]);
  });
});

describe("a page's width on screen", () => {
  it("waits for the pane to have a real width, and never comes out as not a number", () => {
    expect(fitToWidth(0, 612)).toBe(1);
    expect(fitToWidth(Number.NaN, 612)).toBe(1);
    expect(fitToWidth(612, 612)).toBe(1);
    expect(fitToWidth(306, 612)).toBeCloseTo(0.5);
    expect(fitToWidth(400, 14_400)).toBeCloseTo(400 / 14_400);
    const page = usablePageSize(0, 0);
    expect(page).toEqual({ width: 612, height: 792 });
    expect(Number.isNaN(Math.floor(page.width * fitToWidth(400, page.width)))).toBe(false);
    expect(usablePageSize(Number.NaN, 300)).toEqual({ width: 612, height: 792 });
    expect(usablePageSize(400, 700)).toEqual({ width: 400, height: 700 });
  });

  it("fills the room inside the scroll box, whose padding is already taken off", () => {
    expect(Math.floor(612 * fitToWidth(343, 612))).toBe(343);
    expect(Math.floor(612 * fitToWidth(503, 612))).toBe(503);
  });

  it("drops a link whose box is missing a corner or is not made of numbers", () => {
    expect(pageLinks([
      { subtype: "Link", url: "https://example.com/", rect: [0, 0, 1] },
      { subtype: "Link", url: "https://example.com/", rect: [0, 0, Number.NaN, 1] },
      { subtype: "Link", url: "https://example.com/ok", rect: [0, 0, 1, 1] },
    ])).toEqual([{ url: "https://example.com/ok", rect: [0, 0, 1, 1] }]);
  });
});

describe("pageLinks", () => {
  it("keeps web and email links and drops script and file links", () => {
    expect(pageLinks([
      { subtype: "Link", url: "https://example.com/", rect: [0, 0, 1, 1] },
      { subtype: "Link", url: "mailto:a@example.com", rect: [0, 0, 1, 1] },
      { subtype: "Link", url: "javascript:alert(1)", rect: [0, 0, 1, 1] },
      { subtype: "Link", url: "file:///etc/passwd", rect: [0, 0, 1, 1] },
      { subtype: "Text", rect: [0, 0, 1, 1] },
    ]).map((link) => link.url)).toEqual(["https://example.com/", "mailto:a@example.com"]);
  });
});
