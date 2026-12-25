import { describe, expect, it } from "vitest";

import { Editor } from "./editor.ts";
import { KeyReader } from "./keys.ts";

const CTRL = (letter: string) => String.fromCharCode(letter.charCodeAt(0) & 31);
const [LEFT, RIGHT, HOME, WORD_LEFT, WORD_RIGHT, DELETE, BACKSPACE, WORD_BACK] = ["\u001b[D", "\u001b[C", "\u001b[H", "\u001bb", "\u001b[1;5C", "\u001b[3~", "\u007f", "\u001b\u007f"];

/** What is there after these keys, `|` where the next letter goes. */
function typed(start: string, ...pressed: string[]): string {
  const editor = new Editor();
  editor.set(start.replace("|", ""), start.includes("|") ? start.indexOf("|") : undefined);
  for (const bytes of pressed) for (const input of new KeyReader().feed(bytes)) if (input.kind === "key") editor.key(input);
  return `${editor.text.slice(0, editor.at)}|${editor.text.slice(editor.at)}`;
}

const laid = (text: string, columns: number): string[] => {
  const editor = new Editor();
  editor.set(text);
  return editor.rows(columns).map(({ start, end }) => text.slice(start, end));
};

describe("typing", () => {
  it.each<[what: string, start: string, keys: string[], then: string]>([
    ["letters where the cursor is", "ab|d", ["c"], "abc|d"],
    ["a whole glyph at a time", "a👩‍👩‍👧|b", [LEFT, RIGHT, BACKSPACE], "a|b"],
    ["over the end of a line and back", "one\n|two", [LEFT, RIGHT, BACKSPACE], "one|two"],
    ["to the ends of the line it is in", "one\ntwo| words\nthree", [CTRL("e"), "!", HOME, ">"], "one\n>|two words!\nthree"],
    ["a word at a time, in any script", "नमस्ते दुनिया|", [WORD_LEFT], "नमस्ते |दुनिया"],
    ["to the next word's end", "|one, two", [WORD_RIGHT, WORD_RIGHT], "one, two|"],
    ["words away", "look at notes/may.txt|", [CTRL("w"), CTRL("w")], "look |"],
    ["a word away by its letters", "look at may.txt|", [WORD_BACK], "look at |"],
    ["the line away, then the line's end", "one\ntwo|", [CTRL("u"), CTRL("u")], "one|"],
    ["back what was taken away", "one two|", [CTRL("w"), CTRL("a"), CTRL("y")], "two|one "],
    ["forward", "a|bc", [DELETE, CTRL("d")], "a|"],
    ["nothing before the start and after the end", "|", [LEFT, RIGHT, BACKSPACE, DELETE, CTRL("w"), CTRL("u")], "|"],
  ])("takes %s", (_what, start, keys, then) => {
    expect(typed(start, ...keys)).toBe(then);
  });

  it("goes back one step at a time: a word typed, a word taken away", () => {
    expect(typed("|", ..."one two", CTRL("w"), CTRL("_"))).toBe("one two|");
    expect(typed("|", ..."one two", CTRL("w"), CTRL("_"), CTRL("_"))).toBe("one|");
    expect(typed("|", "a", CTRL("_"), CTRL("_"))).toBe("|");
  });

  it("leaves a key alone that writes nothing here", () => {
    const editor = new Editor();
    expect([editor.key({ kind: "key", name: "k", ctrl: true }), editor.key({ kind: "key", name: "f1" }), editor.key({ kind: "key", name: "up" })]).toEqual([false, false, false]);
  });
});

describe("the rows it takes", () => {
  it("breaks at spaces and inside a word that is too long, and keeps every letter", () => {
    expect(laid("compare the prices", 11)).toEqual(["compare the ", "prices"]);
    expect(laid("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
    expect(laid("日本語 ok", 5)).toEqual(["日本", "語 ok"]);
    expect(laid("one\n\ntwo\n", 9)).toEqual(["one", "", "two", ""]);
    for (const text of ["a  b   c    d", "wide 👩‍👩‍👧 glyphs", "x".repeat(40)]) for (const columns of [1, 2, 5, 13]) expect(laid(text, columns).join("")).toBe(text);
  });

  it("moves up and down keeping the column, past a short row too", () => {
    const editor = new Editor();
    editor.set("a long first line\nshort\nand a long last line", 12);
    const at = () => editor.cursor(40);
    expect([editor.move(1, 40), at()]).toEqual([true, { row: 1, column: 5 }]);
    expect([editor.move(1, 40), at()]).toEqual([true, { row: 2, column: 12 }]);
    expect([editor.move(1, 40), at()]).toEqual([false, { row: 2, column: 12 }]);
  });

  it("puts the cursor at the start of the next row, never past the edge", () => {
    const editor = new Editor();
    editor.set("abcdef", 3);
    expect(editor.cursor(3)).toEqual({ row: 1, column: 0 });
    editor.move(-1, 3);
    expect(editor.cursor(3)).toEqual({ row: 0, column: 0 });
    editor.set("abcdef", 2);
    editor.move(1, 3);
    expect(editor.cursor(3)).toEqual({ row: 1, column: 2 });
  });
});
