import { describe, expect, it } from "vitest";

import { withAddedBoards } from "./page-boards.ts";

const board = (name: string, words = name) => `<section data-artboard="${name}"><div><p>${words}<br><img src="a.png"></p></div></section>`;
const PAGE = `<!DOCTYPE html><html><head><style>.a > b{color:red}</style></head><body><main>
<div data-section="A. Sign in">${board("A1")}${board("A2 Tom &amp; Ann")}</div>
<div data-section="B. Pay">${board("B1")}</div>
</main><script>const s = "<section data-artboard='No'>";</script></body></html>`;
const names = (html: string) => [...html.replace(/<script>[\s\S]*?<\/script>/g, "").matchAll(/data-(?:artboard|section)="([^"]*)"/g)].map((match) => match[1]);
const added = (page: string, more: string) => {
  const result = withAddedBoards(page, more);
  if (!result.ok) throw new Error(result.error);
  return result.html;
};

describe("adding designs to a page", () => {
  it("puts a design in its section, a new section after the rest, and one with a known name in its place", () => {
    const html = added(PAGE, `<style>.c{color:blue}</style><div data-section="A. Sign in">${board("A3")}${board("A2 Tom &amp; Ann", "Changed")}</div><div data-section="C. Done">${board("C1")}${board("C2")}</div>`);
    expect(names(html)).toEqual(["A. Sign in", "A1", "A2 Tom &amp; Ann", "A3", "B. Pay", "B1", "C. Done", "C1", "C2"]);
    expect(html).toContain("Changed");
    expect(html).toContain("</style><style>.c{color:blue}</style></head>");
    expect(html.indexOf("C2")).toBeLessThan(html.indexOf("</main>"));
  });

  it("changes the first design and keeps a style it brings", () => {
    const html = added(`${board("One")}${board("Two")}`, `<style>i{}</style>${board("One", "New")}${board("Three")}`);
    expect(html.startsWith('<style>i{}</style><section data-artboard="One"><div><p>New')).toBe(true);
    expect(names(html)).toEqual(["One", "Two", "Three"]);
  });

  it("does not repeat a style the page has, and reads past what HTML lets a page leave open", () => {
    const page = `<style>p{}</style><section data-artboard="One"><ul><li>a<li>b</ul><p>x</section>`;
    const html = added(page, `<style>p{}</style>${board("Two")}`);
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(names(html)).toEqual(["One", "Two"]);
  });

  it("refuses what it cannot place, and says what to send", () => {
    for (const more of ["<p>words</p>", '<section data-artboard="X"><div>', '<style>.a{']) expect(withAddedBoards(PAGE, more)).toMatchObject({ ok: false, error: expect.stringContaining("Send the whole page") });
    expect(withAddedBoards("<p>No designs</p>", board("X"))).toMatchObject({ ok: false });
  });
});
