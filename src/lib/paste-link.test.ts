// @vitest-environment happy-dom
import { fromMarkdown } from "mdast-util-from-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insertKeepingUndo, isWebLink, linkOverSelection, pastedWebLink } from "./paste-link";

describe("pastedWebLink", () => {
  it.each([
    ["https://example.com/brief", "https://example.com/brief"],
    ["  http://example.com/a?b=c#d\n", "http://example.com/a?b=c#d"],
    ["HTTPS://Example.com", "HTTPS://Example.com"],
  ])("takes one http or https address: %j", (pasted, url) => {
    expect(pastedWebLink(pasted)).toBe(url);
  });

  it.each([
    "",
    "   ",
    "example.com",
    "see https://example.com",
    "https://example.com and more",
    "https://a.example https://b.example",
    "https://example.com\nhttps://example.org",
    "javascript:alert(1)",
    "mailto:someone@example.com",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "https://",
    "openmausbot://thread/abc?bot=scout",
  ])("refuses anything else: %j", (pasted) => {
    expect(pastedWebLink(pasted)).toBeNull();
  });

  it("agrees with isWebLink on the trimmed text", () => {
    expect(isWebLink(" https://example.com")).toBe(false);
    expect(isWebLink("https://example.com")).toBe(true);
  });
});

describe("linkOverSelection", () => {
  it("makes the selection the label of a Markdown link", () => {
    expect(linkOverSelection("project brief", "https://example.com/brief")).toBe("[project brief](https://example.com/brief)");
  });

  it.each([
    "https://example.com/docs/AT&amp;T?q=one&lang=en",
    "https://example.com/a&#35;b",
    "https://example.com/path\\",
  ])("keeps the pasted destination after Markdown parsing: %s", (url) => {
    const markdown = linkOverSelection("notes", url)!;
    expect(fromMarkdown(markdown).children).toMatchObject([{ type: "paragraph", children: [{ type: "link", url }] }]);
  });

  it("trims the pasted address", () => {
    expect(linkOverSelection("brief", "  https://example.com/brief\n")).toBe("[brief](https://example.com/brief)");
  });

  it("keeps the selection's outer spaces outside the link", () => {
    expect(linkOverSelection(" brief ", "https://example.com")).toBe(" [brief](https://example.com) ");
  });

  it("escapes brackets and backslashes in the label", () => {
    expect(linkOverSelection("see [v2] a\\b", "https://example.com")).toBe("[see \\[v2\\] a\\\\b](https://example.com)");
  });

  it("encodes parentheses in the address so the link closes where it should", () => {
    expect(linkOverSelection("Foo", "https://en.wikipedia.org/wiki/Foo_(bar)"))
      .toBe("[Foo](https://en.wikipedia.org/wiki/Foo_%28bar%29)");
    expect(linkOverSelection("odd", "https://example.com/a)b")).toBe("[odd](https://example.com/a%29b)");
  });

  it.each([
    ["", "https://example.com"],
    ["   ", "https://example.com"],
    ["two\nlines", "https://example.com"],
    ["\nbrief", "https://example.com"],
    ["brief\n", "https://example.com"],
    ["brief\r", "https://example.com"],
    ["https://old.example", "https://new.example"],
    ["brief", "not a link"],
    ["brief", "see https://example.com"],
    ["brief", "javascript:alert(1)"],
  ])("leaves the paste alone for selection %j and paste %j", (selection, pasted) => {
    expect(linkOverSelection(selection, pasted)).toBeNull();
  });
});

describe("insertKeepingUndo", () => {
  afterEach(() => { Reflect.deleteProperty(document, "execCommand"); });

  function field(value: string, start: number, end: number) {
    const area = document.createElement("textarea");
    area.value = value;
    document.body.append(area);
    area.focus();
    area.setSelectionRange(start, end);
    return area;
  }

  it("inserts through the browser's insertText command, so Undo can take the edit back", () => {
    const area = field("see brief now", 4, 9);
    const command = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: command });
    const fallback = vi.fn();
    insertKeepingUndo(area, "[brief](https://example.com)", fallback);
    expect(command).toHaveBeenCalledWith("insertText", false, "[brief](https://example.com)");
    expect(fallback).not.toHaveBeenCalled();
    area.remove();
  });

  it("hands back the new value and caret where the command is refused", () => {
    const area = field("see brief now", 4, 9);
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    const fallback = vi.fn();
    insertKeepingUndo(area, "[brief](https://example.com)", fallback);
    expect(fallback).toHaveBeenCalledWith("see [brief](https://example.com) now", 32);
    area.remove();
  });
});
