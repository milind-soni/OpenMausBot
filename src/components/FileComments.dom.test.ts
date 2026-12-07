// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetPointedChips, takePointedChips } from "@/lib/pointed-chips";
import { FileCommentLayer } from "./FileComments";

const SOURCE = "Leave Friday at 9.\nBring the red flashlight.\n";
let host: HTMLDivElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  forgetPointedChips();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function layer(path: string, children: ReactNode, source?: string) {
  await act(async () => root.render(createElement(FileCommentLayer, { key: path, threadId: "t1", path, source, children })));
}

const show = (path = "/w/plan.md") => layer(path, createElement("pre", { "data-commentable": "lines" }, SOURCE), SOURCE);

function textNode(within: Element, words: string): Text {
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) if (node.data.includes(words)) return node;
  throw new Error(`no text "${words}"`);
}

function selectBetween(start: [Text, number], end: [Text, number]) {
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}

function selectWords(words: string) {
  const node = textNode(host.querySelector("[data-commentable]")!, words);
  const at = node.data.indexOf(words);
  selectBetween([node, at], [node, at + words.length]);
}

const shortcut = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true })); });
async function startComment(words: string) {
  selectWords(words);
  await shortcut();
}

const noteField = () => host.querySelector<HTMLTextAreaElement>("[data-file-comment-draft] textarea");
const placeLabel = () => host.querySelector("[data-file-comment-draft] p")?.textContent;
async function write(note: string) {
  const field = noteField()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, note);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const save = () => act(async () => host.querySelector<HTMLButtonElement>("[data-file-comment-save]")!.click());

describe("a comment being written", () => {
  it("goes into the message box as soon as it is saved, with its file, place, quote and note", async () => {
    await show();
    await startComment("red flashlight");
    expect(placeLabel()).toBe("Line 2");
    await write("Make it two");
    await save();
    expect(noteField()).toBeNull();
    expect(takePointedChips("t1")!.comments).toEqual([expect.objectContaining({ path: "/w/plan.md", quote: "red flashlight", note: "Make it two", anchor: expect.objectContaining({ kind: "lines", startLine: 2 }) })]);
  });

  it("is not replaced when the person selects other text and presses the shortcut again", async () => {
    await show();
    await startComment("Leave Friday");
    await write("Make it 8");
    await startComment("red flashlight");
    expect(noteField()?.value).toBe("Make it 8");
    expect(host.querySelector("[data-file-comment-draft] blockquote")?.textContent).toBe("Leave Friday");
  });

  it("comes back, words and all, when the person returns to its file, even after a reload", async () => {
    await show();
    await startComment("Leave Friday");
    await write("Make it 8");
    expect(JSON.parse(localStorage.getItem("omb-file-comment-drafts")!)).toEqual({ "t1\u0000/w/plan.md": expect.objectContaining({ note: "Make it 8", draft: expect.objectContaining({ quote: "Leave Friday" }) }) });
    await act(async () => root.unmount());
    root = createRoot(host);
    await show("/w/other.md");
    expect(noteField()).toBeNull();
    await show();
    expect(noteField()?.value).toBe("Make it 8");
    expect(host.querySelector("[data-file-comment-draft] blockquote")?.textContent).toBe("Leave Friday");
  });
});

describe("a comment on a code file", () => {
  it("anchors to the source line under the code viewer's numbers", async () => {
    const { default: CodeViewer } = await import("./file-viewers/CodeViewer");
    const code = "export function load() {\n  return fetch(url);\n}\n";
    await layer("/w/loader.ts", createElement(CodeViewer, { source: code, name: "loader.ts", fill: true }), code);
    await startComment("return fetch");
    expect(placeLabel()).toBe("Line 2");
  });
});

describe("a comment on a PDF", () => {
  it("is placed on the page its selection starts on", async () => {
    await layer("/w/lake-survey.pdf", createElement("div", { "data-commentable": "page" },
      createElement("div", { "data-pdf-page": "1" }, createElement("span", null, "Lake survey 2026")),
      createElement("div", { "data-pdf-page": "2" }, createElement("span", null, "Water clarity fell by a third."))));
    await startComment("clarity fell");
    expect(placeLabel()).toBe("Page 2");
    await save();
    expect(takePointedChips("t1")!.comments[0]).toMatchObject({ quote: "clarity fell", anchor: { kind: "page", page: 2 }, before: "Water ", after: " by a third." });
  });
});

describe("a comment on a spreadsheet", () => {
  const sheet = () => layer("/w/visitor-counts.xlsx", createElement("div", { "data-commentable": "cells", "data-sheet": "Visits" },
    createElement("table", null, createElement("tbody", null,
      createElement("tr", null, createElement("td", { "data-cell": "B4" }, "May"), createElement("td", { "data-cell": "C4" }, "1204")),
      createElement("tr", null, createElement("td", { "data-cell": "B6" }, "June"), createElement("td", { "data-cell": "C6" }, "1380"))))));

  it("names the sheet and the cell a person picked a number in", async () => {
    await sheet();
    await startComment("1204");
    expect(placeLabel()).toBe("Visits, C4");
    await save();
    expect(takePointedChips("t1")!.comments[0]).toMatchObject({ quote: "1204", anchor: { kind: "cells", sheet: "Visits", cells: "C4" } });
  });

  it("names the block of cells a selection runs over, leaving out a cell it only touches", async () => {
    await sheet();
    const cells = host.querySelector("[data-commentable]")!;
    selectBetween([textNode(cells, "1204"), 0], [textNode(cells, "June"), 4]);
    await shortcut();
    expect(placeLabel()).toBe("Visits, B4:C6");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-file-comment-draft] button")!.click());
    selectBetween([textNode(cells, "May"), 0], [textNode(cells, "1204"), 0]);
    await shortcut();
    expect(placeLabel()).toBe("Visits, B4");
  });
});

describe("a comment on a Word file", () => {
  it("is placed by its quote and the words around it", async () => {
    await layer("/w/lake-summary.docx", createElement("div", { "data-commentable": "passage" },
      createElement("h1", null, "Lake summary"), createElement("p", null, "The north shore stays closed until the dock is fixed.")));
    await startComment("stays closed");
    expect(placeLabel()).toBe("Passage");
    await save();
    expect(takePointedChips("t1")!.comments[0]).toMatchObject({ quote: "stays closed", anchor: { kind: "passage" }, after: " until the dock is fixed." });
  });
});

describe("the Comment button", () => {
  const commentButton = () => host.querySelector<HTMLButtonElement>("[data-file-comment-start]");
  const nextFrame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(undefined))); });
  async function select(words: string) {
    selectWords(words);
    await act(async () => { host.querySelector("pre")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
    await nextFrame();
  }

  it("closes once the comment is saved, even when the click that opened it is still settling", async () => {
    await show();
    await select("Leave Friday at 9");
    expect(commentButton()).not.toBeNull();
    await act(async () => {
      commentButton()!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      commentButton()!.click();
    });
    await nextFrame();
    expect(commentButton()).toBeNull();
    await write("Make it 8");
    await save();
    await nextFrame();
    expect(noteField()).toBeNull();
    expect(commentButton()).toBeNull();
  });

  it("closes when the selection is gone", async () => {
    await show();
    await select("red flashlight");
    expect(commentButton()).not.toBeNull();
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(commentButton()).toBeNull();
  });
});
