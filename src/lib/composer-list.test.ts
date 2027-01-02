import { describe, expect, it, vi } from "vitest";
import { applyComposerListKey, continueComposerList, indentComposerList } from "./composer-list";

describe("continueComposerList", () => {
  it("continues a bullet list on the next line", () => {
    const text = "- first";
    expect(continueComposerList(text, text.length)).toEqual({
      text: "- first\n- ",
      caret: "- first\n- ".length,
    });
  });

  it("increments an ordered list marker", () => {
    const text = "1. first";
    expect(continueComposerList(text, text.length)).toEqual({
      text: "1. first\n2. ",
      caret: "1. first\n2. ".length,
    });
  });

  it("keeps a closing parenthesis on ordered markers", () => {
    const text = "3) item";
    expect(continueComposerList(text, text.length)).toEqual({
      text: "3) item\n4) ",
      caret: "3) item\n4) ".length,
    });
  });

  it("preserves indent when continuing", () => {
    const text = "  - nested";
    expect(continueComposerList(text, text.length)).toEqual({
      text: "  - nested\n  - ",
      caret: "  - nested\n  - ".length,
    });
  });

  it("ends the list when the current item is empty", () => {
    const text = "1. first\n2. ";
    expect(continueComposerList(text, text.length)).toEqual({
      text: "1. first\n",
      caret: "1. first\n".length,
    });
  });

  it("removes a lone empty list line", () => {
    expect(continueComposerList("- ", 2)).toEqual({ text: "", caret: 0 });
  });

  it("keeps indent when ending an indented empty item", () => {
    expect(continueComposerList("  - ", 4)).toEqual({ text: "  ", caret: 2 });
  });

  it("splits mid-line content onto the next numbered item", () => {
    const text = "1. hello world";
    const caret = "1. hello".length;
    expect(continueComposerList(text, caret)).toEqual({
      text: "1. hello\n2.  world",
      caret: "1. hello\n2. ".length,
    });
  });

  it("leaves ordinary lines alone", () => {
    expect(continueComposerList("plain", 5)).toBeNull();
    expect(continueComposerList("1.first", 7)).toBeNull();
    expect(continueComposerList("note: item", 10)).toBeNull();
  });

  it("does not continue when the caret is before the item body", () => {
    expect(continueComposerList("- item", 0)).toBeNull();
    expect(continueComposerList("- item", 1)).toBeNull();
    expect(continueComposerList("  - item", 2)).toBeNull();
  });
});

describe("indentComposerList", () => {
  it("indents a list item by two spaces", () => {
    const text = "- item";
    expect(indentComposerList(text, text.length, 1)).toEqual({
      text: "  - item",
      caret: "  - item".length,
    });
  });

  it("outdents by two spaces", () => {
    const text = "  - item";
    expect(indentComposerList(text, text.length, -1)).toEqual({
      text: "- item",
      caret: "- item".length,
    });
  });

  it("outdents a single leftover space", () => {
    expect(indentComposerList(" - item", 7, -1)).toEqual({
      text: "- item",
      caret: 6,
    });
  });

  it("does not outdent past the margin", () => {
    expect(indentComposerList("- item", 6, -1)).toBeNull();
  });

  it("leaves ordinary lines alone", () => {
    expect(indentComposerList("plain", 5, 1)).toBeNull();
  });
});

describe("applyComposerListKey", () => {
  it.each(["Enter", "Tab"])("leaves %s alone on list-like lines inside fenced code", (key) => {
    const apply = vi.fn();
    const press = (before: string, after = "") => {
      const currentTarget = { selectionStart: before.length, selectionEnd: before.length };
      return applyComposerListKey({ key, preventDefault: vi.fn(), currentTarget }, before + after, before.length, apply);
    };
    expect(press("Example:\n\n```yaml\n- value", "\n```")).toBe(false);
    expect(press("- Sample:\n  ```yaml\n  - value")).toBe(false);
    expect(press("~~~~text\n~~~\n1. line")).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(press("~~~text\n- value\n~~~\n- actual item")).toBe(true);
  });

  it("handles Enter continue and Tab indent", () => {
    const apply = vi.fn();
    const event = {
      key: "Enter",
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 7, selectionEnd: 7 },
    };
    expect(applyComposerListKey(event, "1. item", 7, apply)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith({ text: "1. item\n2. ", caret: "1. item\n2. ".length });

    event.preventDefault.mockClear();
    apply.mockClear();
    const tab = {
      key: "Tab",
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 6, selectionEnd: 6 },
    };
    expect(applyComposerListKey(tab, "- item", 6, apply)).toBe(true);
    expect(tab.preventDefault).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith({ text: "  - item", caret: 8 });

    apply.mockClear();
    const shiftTab = {
      key: "Tab",
      shiftKey: true,
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 8, selectionEnd: 8 },
    };
    expect(applyComposerListKey(shiftTab, "  - item", 8, apply)).toBe(true);
    expect(apply).toHaveBeenCalledWith({ text: "- item", caret: 6 });
  });

  it("ignores plain lines, selections, and modified Tab", () => {
    const apply = vi.fn();
    const event = {
      key: "Enter",
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 5, selectionEnd: 5 },
    };
    expect(applyComposerListKey(event, "plain", 5, apply)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    expect(applyComposerListKey({
      key: "Tab",
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 0, selectionEnd: 4 },
    }, "- item", 0, apply)).toBe(false);

    expect(applyComposerListKey({
      key: "Tab",
      ctrlKey: true,
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 6, selectionEnd: 6 },
    }, "- item", 6, apply)).toBe(false);
  });
});
