// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { botHtmlDocument } from "../../../shared/app-frame/document";
import { designFileName, fontRules, pageOf, picturesPdf, sameBoards, withBoards } from "./design-files";

const board = (name: string, inner: string) => `<section data-artboard="${name}">${inner}</section>`;
const HTML = `<!DOCTYPE html><html lang="en"><head><title>Plans</title><style>h1{color:red}</style><script>window.mine = 1</script></head><body class="b"><main>${board("Calm", "<h1>Choose</h1>")}\n${board("Bold", "<h1>Pick</h1>")}</main><script>go()</script></body></html>`;
const source = () => pageOf(botHtmlDocument({ messageId: "a1", rev: 0, html: HTML }).srcdoc);
const shown = (first = "<h1>Choose</h1>") => [{ name: "Calm", from: 0, html: board("Calm", first) }, { name: "Bold", from: 1, html: board("Bold", "<h1>Pick</h1>") }];

describe("a page saved from its edited artboards", () => {
  it("is the bot's own page: none of the app's policy, styles or scripts, and all of its own", () => {
    const html = withBoards(source(), shown());
    expect(html).not.toMatch(/Content-Security-Policy|mausbot\/|--color-text-primary/);
    expect(html).toContain("window.mine = 1");
    expect(html).toContain("go()");
    expect(html).toContain("h1{color:red}");
    expect(html).toContain("<title>Plans</title>");
  });

  it("changes, removes and adds artboards where they stand", () => {
    const html = withBoards(source(), [{ name: "Calm", from: 0, html: board("Calm", "<h1>New words</h1>") }, { name: "Third", from: null, html: board("Third", "<p>3</p>") }]);
    expect(html).toMatch(/<main><section data-artboard="Calm"><h1>New words<\/h1><\/section><section data-artboard="Third"><p>3<\/p><\/section>\s*<\/main>/);
    expect(html).not.toContain("Bold");
  });

  it("knows a page whose scripts drew or changed its designs, whose source the edits can't go back into", () => {
    expect(sameBoards(source(), shown())).toBe(true);
    expect(sameBoards(source(), shown("<h1>Written by a script</h1>"))).toBe(false);
    expect(sameBoards(source(), shown("<h1>Choose</h1><p></p>"))).toBe(false);
    expect(sameBoards(source(), shown().slice(1))).toBe(false);
    expect(sameBoards(pageOf("<p>none</p>"), [])).toBe(false);
  });
});

describe("the fonts an exported picture carries", () => {
  const SHEET = "https://fonts.googleapis.com/css2?family=Inter";
  const rule = (range: string, file: string, style = "normal") => `@font-face { font-family: 'Inter'; font-style: ${style}; font-weight: 400; src: url(${file}) format('woff2'); unicode-range: ${range}; }`;
  const css = [rule("U+0000-00FF, U+0131", "https://fonts.gstatic.com/latin.woff2"), rule("U+0400-04FF", "https://fonts.gstatic.com/cyrillic.woff2"), rule("U+0000-00FF, U+0131", "https://evil.example/latin.woff2", "italic")].join("\n");
  const get = vi.fn(async (address: string) => new Response(address === SHEET ? css : new Uint8Array([1, 2, 3])));
  const faces = [{ family: "Inter", weight: "400", style: "normal", range: "U+0-FF, U+131" }, { family: "Inter", weight: "400", style: "italic", range: "U+0-FF, U+131" }];

  it("are the ones the page loaded, fetched only from the hosts its policy allows", async () => {
    const rules = await fontRules({ what: "fonts", sheets: [SHEET, "https://evil.example/a.css", "not a url"], faces }, get as unknown as typeof fetch);
    expect(rules.match(/@font-face/g)).toHaveLength(1);
    expect(rules).toContain("url(data:font/woff2;base64,AQID)");
    expect(get.mock.calls.map(([address]) => address)).toEqual([SHEET, "https://fonts.gstatic.com/latin.woff2"]);
  });

  it("are none when nothing was loaded or the sheet can't be reached", async () => {
    expect(await fontRules({ what: "fonts", sheets: [SHEET], faces: [] }, get as unknown as typeof fetch)).toBe("");
    expect(await fontRules({ what: "fonts", sheets: [SHEET], faces }, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe("");
  });
});

describe("exported files", () => {
  it("writes a PDF with a page for each design, whose table points at each object", () => {
    const picture = { url: `data:image/jpeg;base64,${btoa("JPEG")}`, width: 400, height: 800, pixels: { width: 800, height: 1600 } };
    const text = Array.from(picturesPdf([picture, picture]), (byte) => String.fromCharCode(byte)).join("");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text.match(/\/Type\/Page\//g)).toHaveLength(2);
    expect(text).toContain("/MediaBox[0 0 300.00 600.00]");
    expect(text).toContain("/Width 800/Height 1600");
    const table = text.slice(text.indexOf("xref\n")).split("\n").slice(3, 11);
    table.forEach((row, index) => expect(text.slice(Number(row.slice(0, 10))).startsWith(`${index + 1} 0 obj`), row).toBe(true));
    expect(Number(/startxref\n(\d+)/.exec(text)![1])).toBe(text.indexOf("xref\n"));
  });

  it("names a file after its design without what a file name can't hold", () => {
    expect(designFileName("Plans: A/B", "png")).toBe("Plans A B.png");
    expect(designFileName("../..", "pdf")).toBe("design.pdf");
    expect(designFileName("மொழி", "png")).toBe("மொழி.png");
  });
});
