import { describe, expect, it } from "vitest";
import { applyMarkdownFormat, changedRange, previewSource, splitFrontmatter, type MarkdownFormat } from "./markdown-format";

const OPEN = "«";
const CLOSE = "»";

/** "a «b» c": the text with the selection between the marks, in and out. */
function fmt(marked: string, format: MarkdownFormat): string {
  const start = marked.indexOf(OPEN);
  const text = marked.replace(OPEN, "").replace(CLOSE, "");
  const end = marked.indexOf(CLOSE) - 1;
  const result = applyMarkdownFormat(text, start, end, format);
  return `${result.text.slice(0, result.start)}${OPEN}${result.text.slice(result.start, result.end)}${CLOSE}${result.text.slice(result.end)}`;
}

describe("bold, italic and code", () => {
  it("wraps the selection and keeps the words selected", () => {
    expect(fmt("a «b» c", "bold")).toBe("a **«b»** c");
    expect(fmt("«b»", "italic")).toBe("*«b»*");
    expect(fmt("«b»", "code")).toBe("`«b»`");
  });

  it("takes the marks off again, around or inside the selection", () => {
    expect(fmt("a **«b»** c", "bold")).toBe("a «b» c");
    expect(fmt("a «**b**» c", "bold")).toBe("a «b» c");
    expect(fmt("*«b»*", "italic")).toBe("«b»");
  });

  it("puts the caret between the marks when nothing is selected, and removes an empty pair", () => {
    expect(fmt("a «»c", "bold")).toBe("a **«»**c");
    expect(fmt("a **«»**c", "bold")).toBe("a «»c");
  });

  it("does not take bold for italic, and takes italic off bold-italic text", () => {
    expect(fmt("**«b»**", "italic")).toBe("***«b»***");
    expect(fmt("***«b»***", "italic")).toBe("**«b»**");
  });

  it("keeps spaces at the edges of the selection outside the marks", () => {
    expect(fmt("a« b »c", "bold")).toBe("a **«b»** c");
    expect(fmt("a«  b»c", "italic")).toBe("a  *«b»*c");
  });
});

describe("link", () => {
  it("makes the selection the link text and leaves the caret for the address", () => {
    expect(fmt("see «docs»", "link")).toBe("see [docs](«»)");
  });

  it("starts an empty link with the caret in the text", () => {
    expect(fmt("see «»", "link")).toBe("see [«»]()");
  });

  it("takes a selected address as the address", () => {
    expect(fmt("«https://example.com»", "link")).toBe("[«»](https://example.com)");
  });
});

describe("heading", () => {
  it("adds and removes a second-level heading, and sets the level", () => {
    expect(fmt("«title»", "heading")).toBe("«## title»");
    expect(fmt("«## title»", "heading")).toBe("«title»");
    expect(fmt("«### title»", "heading")).toBe("«## title»");
  });

  it("moves the caret with the text when nothing is selected", () => {
    expect(fmt("ti«»tle", "heading")).toBe("## ti«»tle");
  });
});

describe("lists", () => {
  it("makes every selected line a bullet, and takes them back", () => {
    expect(fmt("«one\ntwo»", "bullet")).toBe("«- one\n- two»");
    expect(fmt("«- one\n- two»", "bullet")).toBe("«one\ntwo»");
  });

  it("numbers the lines in order, and takes the numbers back", () => {
    expect(fmt("«a\nb\nc»", "numbered")).toBe("«1. a\n2. b\n3. c»");
    expect(fmt("«1. a\n2. b»", "numbered")).toBe("«a\nb»");
  });

  it("makes a checklist, and takes it back", () => {
    expect(fmt("«a\nb»", "checklist")).toBe("«- [ ] a\n- [ ] b»");
    expect(fmt("«- [ ] a\n- [x] b»", "checklist")).toBe("«a\nb»");
  });

  it("turns one kind of list into another", () => {
    expect(fmt("«1. one\n2. two»", "bullet")).toBe("«- one\n- two»");
    expect(fmt("«- a\n- b»", "numbered")).toBe("«1. a\n2. b»");
    expect(fmt("«- a»", "checklist")).toBe("«- [ ] a»");
    expect(fmt("«- [ ] one»", "bullet")).toBe("«- one»");
  });

  it("leaves blank lines alone and does not number them", () => {
    expect(fmt("«one\n\ntwo»", "bullet")).toBe("«- one\n\n- two»");
    expect(fmt("«a\n\nb»", "numbered")).toBe("«1. a\n\n2. b»");
  });

  it("keeps the indentation", () => {
    expect(fmt("«  one»", "bullet")).toBe("«  - one»");
  });

  it("starts a list on an empty line", () => {
    expect(fmt("«»", "bullet")).toBe("- «»");
  });

  it("changes only the caret's line when nothing is selected", () => {
    expect(fmt("a\nb«»\nc", "bullet")).toBe("a\n- b«»\nc");
  });

  it("does not take in the line the selection only reaches the start of", () => {
    expect(fmt("«one\n»two", "bullet")).toBe("«- one»\ntwo");
  });
});

describe("changedRange", () => {
  const applied = (before: string, after: string): string => {
    const range = changedRange(before, after);
    return `${before.slice(0, range.from)}${range.insert}${before.slice(range.to)}`;
  };

  it("finds what was inserted", () => {
    expect(changedRange("abc", "abXc")).toEqual({ from: 2, to: 2, insert: "X" });
  });

  it("finds what was removed", () => {
    expect(changedRange("abXc", "abc")).toEqual({ from: 2, to: 3, insert: "" });
  });

  it("finds nothing when nothing changed", () => {
    expect(changedRange("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
  });

  it("does not count a repeated letter twice", () => {
    expect(applied("aa", "aaa")).toBe("aaa");
    expect(applied("aaa", "aa")).toBe("aa");
  });

  it("replaces what differs", () => {
    expect(applied("**a**", "a")).toBe("a");
  });
});

describe("front matter", () => {
  it("splits a skill file into its header and its text", () => {
    expect(splitFrontmatter("---\nname: x\n---\n# Hi")).toEqual({ frontmatter: "name: x", body: "# Hi" });
  });

  it("reads Windows line endings", () => {
    expect(splitFrontmatter("---\r\nname: x\r\n---\r\nBody")).toEqual({ frontmatter: "name: x", body: "Body" });
  });

  it("finds no header in a file without one, or with one that never ends", () => {
    expect(splitFrontmatter("# Hi\n---\nnot: header\n---\n")).toEqual({ frontmatter: null, body: "# Hi\n---\nnot: header\n---\n" });
    expect(splitFrontmatter("---\nunclosed")).toEqual({ frontmatter: null, body: "---\nunclosed" });
  });

  it("shows the header as a code block above the text", () => {
    expect(previewSource("---\nname: x\n---\n# Hi")).toBe("```yaml\nname: x\n```\n\n# Hi");
    expect(previewSource("# Hi")).toBe("# Hi");
  });

  it("uses a longer fence when the header holds one", () => {
    expect(previewSource("---\nnote: ```\n---\nBody")).toBe("````yaml\nnote: ```\n````\n\nBody");
    expect(previewSource("---\na ````` b\n---\nBody")).toBe("``````yaml\na ````` b\n``````\n\nBody");
    expect(previewSource(`---\n${"`".repeat(5000)}\n---\nB`).startsWith(`${"`".repeat(5001)}yaml`)).toBe(true);
  });

  it("reads a header after a byte order mark, and shows nothing for an empty one", () => {
    expect(splitFrontmatter("﻿---\nname: x\n---\nBody")).toEqual({ frontmatter: "name: x", body: "Body" });
    expect(splitFrontmatter("---\n---\nBody")).toEqual({ frontmatter: "", body: "Body" });
    expect(previewSource("---\n---\nBody")).toBe("Body");
  });
});
