import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ASCII = /^[\x20-\x7e]*$/;
// Controls move the cursor or recolour the screen; the bidirectional overrides make a command read differently from what runs.
const UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_ALL = new RegExp(UNSAFE.source, "gu");

/** Security invariant: every string that reaches a terminal passes through here, whoever wrote it. */
export const visible = (text: string): string => (UNSAFE.test(text) ? text.replace(UNSAFE_ALL, "") : text);

// What nobody would see. A joiner or a variation of the character before it stays: emoji and the words of some languages are written with them.
const HIDDEN = /(?!(?<=[^\p{ASCII}\p{DI}\p{Cf}]\p{VS}?)[\u200c\u200d\p{VS}]|\ufe0f\u20e3)(?![\n\t])[\p{Cc}\p{Cf}\p{DI}\u2028\u2029\u2800]/gu;
const OTHER_SPACES = /(?! )\p{Zs}/gu;
const written = (glyph: string): string => {
  const code = glyph.codePointAt(0)!.toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
};
/** Security invariant: words a person says yes to pass through here first. Left out, a hidden character could take the rest of a command with it. */
export const spelledOut = (text: string): string => text.replace(/\r\n/g, "\n").replace(HIDDEN, written);
/** A shell takes any other space for a letter. */
export const spelledCommand = (text: string): string => spelledOut(text).replace(OTHER_SPACES, written);

const TAB = 4;
// stripVTControlCharacters leaves the address of some OSC 8 links behind as text (nodejs/node#64313).
const [ESC, BEL, OSC_START, ST] = ["\u001b", "\u0007", "\u009d", "\u009c"];
const OSC = new RegExp(`(?:${ESC}\\]|${OSC_START})[^${BEL}${ESC}${ST}]*(?:${BEL}|${ESC}\\\\|${ST})?`, "g");

const BREAK = /\r\n?|[\n\v\f\u0085\u2028\u2029]/;

/** Someone else's text as lines: whole escape sequences gone, tabs as spaces.
 * Security invariant: `visible` comes last, because taking one sequence out can put another together. */
export function plainLines(text: string): string[] {
  return stripVTControlCharacters(text.replace(OSC, "")).split(BREAK).map((line) => {
    let out = "";
    for (const part of line.split(/(\t)/)) out += part === "\t" ? " ".repeat(TAB - (textWidth(out) % TAB)) : visible(part);
    return out;
  });
}

export const oneLineOf = (text: string): string => plainLines(text).join(" ").replace(/\s+/g, " ").trim();

/** Broken between words only, so an address or a command that has a row to itself can still be copied whole. */
export function wordRows(words: string, columns: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of words.split(" ")) {
    if (row && textWidth(`${row} ${word}`) > columns) {
      rows.push(row);
      row = word;
    } else row = row ? `${row} ${word}` : word;
  }
  return [...rows, row];
}

const widths = new Map<string, number>();

export function glyphWidth(glyph: string): number {
  if (glyph.length === 1 && glyph >= " " && glyph <= "~") return 1;
  let width = widths.get(glyph);
  if (width === undefined) {
    width = Math.min(2, stringWidth(glyph));
    if (widths.size > 20_000) widths.clear();
    widths.set(glyph, width);
  }
  return width;
}

export function glyphs(text: string): string[] {
  return ASCII.test(text) ? [...text] : Array.from(segmenter.segment(text), (part) => part.segment);
}

export function textWidth(text: string): number {
  if (ASCII.test(text)) return text.length;
  let width = 0;
  for (const glyph of glyphs(text)) width += glyphWidth(glyph);
  return width;
}
