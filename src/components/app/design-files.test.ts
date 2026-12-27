// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { botHtmlDocument } from "../../../shared/app-frame/document";
import { designFileName, fontRules, oneBoard, pageOf, picturesPdf, playable, sameBoards, withBoards, zipOf } from "./design-files";

const board = (name: string, inner: string) => `<section data-artboard="${name}">${inner}</section>`;
const HTML = `<!DOCTYPE html><html lang="en"><head><title>Plans</title><style>h1{color:red}</style><script>window.mine = 1</script></head><body class="b"><main>${board("Calm", "<h1>Choose</h1>")}\n${board("Bold", "<h1>Pick</h1>")}</main><script>go()</script></body></html>`;
const source = () => pageOf(botHtmlDocument({ messageId: "a1", rev: 0, html: HTML }).srcdoc);
type Piece = { kind?: "artboard" | "note" | "drawing"; in?: number | null; name: string; from: number | null; html: string };
type Group = { kind: "page" | "section"; name: string; from: number | null; in: number | null };
const canvas = (pieces: Piece[], groups: Group[] = [], tweaks = "") => ({ boards: pieces.map((piece) => ({ kind: "artboard" as const, in: null, ...piece })), groups, tweaks });
const pieces = (first = "<h1>Choose</h1>"): Piece[] => [{ name: "Calm", from: 0, html: board("Calm", first) }, { name: "Bold", from: 1, html: board("Bold", "<h1>Pick</h1>") }];
const shown = (first?: string) => canvas(pieces(first));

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
    const html = withBoards(source(), canvas([{ name: "Calm", from: 0, html: board("Calm", "<h1>New words</h1>") }, { name: "Third", from: null, html: board("Third", "<p>3</p>") }]));
    expect(html).toMatch(/<main><section data-artboard="Calm"><h1>New words<\/h1><\/section><section data-artboard="Third"><p>3<\/p><\/section>\s*<\/main>/);
    expect(html).not.toContain("Bold");
  });

  it("knows a page whose scripts drew or changed its designs, whose source the edits can't go back into", () => {
    expect(sameBoards(source(), shown())).toBe(true);
    expect(sameBoards(source(), shown("<h1>Written by a script</h1>"))).toBe(false);
    expect(sameBoards(source(), shown("<h1>Choose</h1><p></p>"))).toBe(false);
    expect(sameBoards(source(), canvas(pieces().slice(1)))).toBe(false);
    expect(sameBoards(pageOf("<p>none</p>"), canvas([]))).toBe(false);
  });
});

describe("a canvas with pages, sections and notes", () => {
  const NOTE = '<aside data-note="" style="display:none">Why blue?</aside>';
  const rows = `<!DOCTYPE html><html><head><style data-tweaks>:root{--ink:#111}</style></head><body><main><section data-section="A. Sign in">${board("One", "<p>1</p>")}</section><section data-section="B. Pay">${board("Two", "<p>2</p>")}</section></main></body></html>`;
  const sections: Group[] = [{ kind: "section", name: "A. Sign in", from: 0, in: null }, { kind: "section", name: "B. Pay", from: 1, in: null }];
  const one = { name: "One", from: 0, in: 0, html: board("One", "<p>1</p>") }, two = { name: "Two", from: 1, in: 1, html: board("Two", "<p>2</p>") };

  it("keeps each design in its section, and a note on the canvas itself", () => {
    const html = withBoards(pageOf(rows), canvas([one, { name: "One 2", from: null, in: 0, html: board("One 2", "") }, two, { kind: "note", name: "Why blue?", from: null, html: NOTE }], sections));
    expect(html).toMatch(/<section data-section="A\. Sign in"><section data-artboard="One">.*?<\/section><section data-artboard="One 2"><\/section><\/section><section data-section="B\. Pay">.*?<\/section><\/section><aside data-note=""/);
    expect(html).toContain("--ink:#111");
  });

  it("moves everything onto a first page when a second is added, and drops a page that was removed", () => {
    const paged: Group[] = [{ kind: "page", name: "Page 1", from: null, in: null }, { ...sections[0]!, in: 0 }, { ...sections[1]!, in: 0 }, { kind: "page", name: "Page 2", from: null, in: null }];
    const html = withBoards(pageOf(rows), canvas([{ ...one, in: 1 }, { ...two, in: 2 }, { name: "Three", from: null, in: 3, html: board("Three", "") }], paged, ":root{--ink:#222}"));
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(Array.from(page.querySelectorAll("[data-page]"), (each) => [each.getAttribute("data-page"), each.querySelectorAll("[data-artboard]").length])).toEqual([["Page 1", 2], ["Page 2", 1]]);
    expect(page.querySelector('[data-page="Page 1"]')!.querySelectorAll("[data-section]")).toHaveLength(2);
    expect(html).toContain("--ink:#222");
    expect(html).not.toContain("--ink:#111");
    const less = withBoards(pageOf(html), canvas([{ ...one, in: 1 }, { ...two, in: 2 }], [{ kind: "page", name: "Page 1", from: 0, in: null }, { ...sections[0]!, from: 1, in: 0 }, { ...sections[1]!, from: 2, in: 0 }]));
    expect(less).not.toContain("Page 2");
    expect(less).toContain('data-artboard="Two"');
  });

  it("exports one design alone, and plays the canvas with the app's own policy still first", () => {
    const alone = oneBoard(withBoards(pageOf(rows), canvas([one, two, { kind: "note", name: "n", from: null, html: NOTE }], sections)), 1);
    expect(alone).toContain('data-artboard="Two"');
    expect(alone).not.toMatch(/data-artboard="One"|data-note/);
    const srcdoc = botHtmlDocument({ messageId: "a1", rev: 0, html: rows }).srcdoc;
    const played = playable(srcdoc, canvas([{ ...one, html: board("One", "<p>edited</p>") }, two], sections));
    expect(played).toContain("edited");
    expect(played.indexOf("Content-Security-Policy")).toBeLessThan(played.indexOf("<script"));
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

  it("packs pictures in a zip that a reader can list and check, two of one name included", async () => {
    const bytes = new Uint8Array(await zipOf([{ name: "Plan.png", data: new TextEncoder().encode("123456789") }, { name: "Plan.png", data: new Uint8Array([1]) }]).arrayBuffer());
    const view = new DataView(bytes.buffer), end = bytes.length - 22;
    expect([view.getUint32(0, true), view.getUint32(end, true), view.getUint16(end + 10, true)]).toEqual([0x04034b50, 0x06054b50, 2]);
    expect(view.getUint32(14, true)).toBe(0xcbf43926);
    const central = view.getUint32(end + 16, true);
    expect([view.getUint32(central, true), view.getUint32(central + 42, true), view.getUint32(central + 46 + 8 + 42, true)]).toEqual([0x02014b50, 0, 30 + 8 + 9]);
    expect(new TextDecoder().decode(bytes)).toContain("Plan 2.png");
  });

  it("names a file after its design without what a file name can't hold", () => {
    expect(designFileName("Plans: A/B", "png")).toBe("Plans A B.png");
    expect(designFileName("../..", "pdf")).toBe("design.pdf");
    expect(designFileName("மொழி", "png")).toBe("மொழி.png");
  });
});
