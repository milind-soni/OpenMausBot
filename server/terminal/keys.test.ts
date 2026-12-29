import { describe, expect, it } from "vitest";

import { KeyReader, type Input, type Key } from "./keys.ts";

const read = (bytes: string): Input[] => {
  const reader = new KeyReader();
  return [...reader.feed(bytes), ...reader.settle()];
};
/** ctrl-alt-shift-name, with the text in quotes when the key types some. */
const short = (input: Input): string => {
  if (input.kind !== "key") return input.kind === "paste" ? `paste ${JSON.stringify(input.text)}` : JSON.stringify(input);
  const { ctrl, alt, shift, name, text } = input;
  return [ctrl && "ctrl", alt && "alt", shift && "shift", text === undefined ? name : `'${text}'`].filter(Boolean).join("-");
};

const PRESSES: ReadonlyArray<[what: string, bytes: string, ...keys: string[]]> = [
  ["letters", "hi", "'hi'"], ["text beyond ASCII", "né 日本 👩‍👩‍👧", "'né 日本 👩‍👩‍👧'"],
  ["Enter, Tab and Backspace", "\r\t\u007f", "enter", "tab", "backspace"], ["Ctrl-J, a new line where Shift-Enter is not told apart", "\n", "ctrl-j"],
  ["Ctrl letters", "\u0001\u0003\u001a\u000b", "ctrl-a", "ctrl-c", "ctrl-z", "ctrl-k"],
  ["arrows, both ways terminals send them", "\u001b[A\u001bOB\u001b[1;5C\u001b[1;2D", "up", "down", "ctrl-right", "shift-left"],
  ["Home, End, Page Up, Page Down, Delete", "\u001b[H\u001b[4~\u001b[5~\u001b[6~\u001b[3~", "home", "end", "pageup", "pagedown", "delete"],
  ["Shift-Tab", "\u001b[Z", "shift-tab"], ["Alt with a letter and with Enter", "\u001bb\u001bB\u001b\r", "alt-b", "alt-shift-b", "alt-enter"],
  ["Escape pressed twice", "\u001b\u001b", "escape", "escape"], ["Alt with an arrow, the three ways", "\u001b\u001b[A\u001b[1;3B\u001b[1;9C", "alt-up", "alt-down", "alt-right"],
  ["Escape, then a paste", "\u001b\u001b[200~y\u001b[201~", "escape", 'paste "y"'],
  ["the kitty protocol", "\u001b[27u\u001b[13;2u\u001b[99;5u\u001b[13;5u", "escape", "shift-enter", "ctrl-c", "ctrl-enter"],
  ["Ctrl-C on a Cyrillic keyboard", "\u001b[1089::99;5u", "ctrl-c"], ["a key let go", "\u001b[97;1:3u", ""], ["the keypad", "\u001b[57400u\u001b[57414u", "'1'", "enter"],
  ["xterm's modifyOtherKeys", "\u001b[27;2;13~\u001b[27;5;99~\u001b[27;2;33~", "shift-enter", "ctrl-c", "shift-'!'"],
  ["a paste, whatever is in it", "\u001b[200~ls\r\u001b[Arm -rf\n\u001b[201~x", 'paste "ls\\r\\u001b[Arm -rf\\n"', "'x'"],
  ["mouse reports, old and new", "\u001b[M !!\u001b[<64;10;5Ma", "'a'"], ["a report nobody asked for", "\u001b[?2026;2$y\u001b[12;40R\u001bP1+r544e\u001b\\ok", "'ok'"],
  ["a title or a clipboard sent back", "\u001b]52;c;cm0gLXJm\u0007\u001b]2;evil\u001b\\q", "'q'"],
];

describe("what a person pressed", () => {
  it.each(PRESSES)("reads %s", (_what, bytes, ...keys) => {
    expect(read(bytes).map(short)).toEqual(keys.filter(Boolean));
  });

  it("reads the same wherever the bytes were split", () => {
    for (const [what, bytes, ...keys] of PRESSES) {
      for (let at = 1; at < bytes.length; at++) {
        const reader = new KeyReader();
        const inputs = [...reader.feed(bytes.slice(0, at)), ...reader.feed(bytes.slice(at)), ...reader.settle()].map(short);
        // Text split in two is typed in two.
        expect(inputs.join(" ").replaceAll("' '", ""), `${what}, split at ${at}`).toBe(keys.filter(Boolean).join(" "));
      }
    }
  });

  it("waits to know whether Escape begins a sequence, and a pause says it does not", () => {
    const reader = new KeyReader();
    expect([reader.feed("\u001b"), reader.waiting]).toEqual([[], "key"]);
    expect([reader.settle().map(short), reader.waiting]).toEqual([["escape"], null]);
  });

  it("gives up a paste whose end never comes", () => {
    const reader = new KeyReader();
    expect([reader.feed("\u001b[200~half of it"), reader.waiting]).toEqual([[], "paste"]);
    expect(reader.settle()).toEqual([{ kind: "paste", text: "half of it" }]);
    expect(reader.feed("a").map(short)).toEqual(["'a'"]);
  });

  it("never takes a word for the key of that name, nor a pasted line's end for a press of Enter", () => {
    const names = (bytes: string) => new KeyReader().feed(bytes).map((input) => (input.kind === "key" ? `${input.alt ? "alt-" : ""}${input.name}` : input.kind));
    expect([names("end"), names("up"), names("e")]).toEqual([["text"], ["text"], ["e"]]);
    expect(names("one\r\rtwo\r")).toEqual(["text", "alt-enter", "alt-enter", "text", "enter"]);
  });

  it("tells a press from a lump of input", () => {
    const alone = (bytes: string) => read(bytes).map((input) => (input as Key).alone ?? false);
    expect([alone("y"), alone("\u001b[121u"), alone("y\r"), alone("\u001b")]).toEqual([[true], [true], [false, false], [true]]);
  });

  it("reads the colours it asked for, and the end of the answers", () => {
    expect(read("\u001b]11;rgb:1e1e/1e1e/2e2e\u001b\\\u001b]10;rgb:ff/80/00\u0007\u001b[?62;22c\u001b[I\u001b[O")).toEqual([
      { kind: "colour", of: "ground", rgb: 0x1e1e2e }, { kind: "colour", of: "ink", rgb: 0xff8000 }, { kind: "identified" }, { kind: "focus", here: true }, { kind: "focus", here: false },
    ]);
  });
});
