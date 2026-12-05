import { describe, expect, it, vi } from "vitest";
import { applyComposerListEnter, continueComposerList } from "./composer-list";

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

  it("applyComposerListEnter prevents default only when a list edit applies", () => {
    const apply = vi.fn();
    const event = {
      key: "Enter",
      preventDefault: vi.fn(),
      currentTarget: { selectionStart: 7, selectionEnd: 7 },
    };
    expect(applyComposerListEnter(event, "1. item", 7, apply)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith({ text: "1. item\n2. ", caret: "1. item\n2. ".length });

    event.preventDefault.mockClear();
    apply.mockClear();
    expect(applyComposerListEnter({ ...event, currentTarget: { selectionStart: 5, selectionEnd: 5 } }, "plain", 5, apply)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
});
