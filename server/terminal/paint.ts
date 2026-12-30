import { clip, linkTarget, lineWidth, sgr, type Depth, type Line } from "./style.ts";
import { glyphs, glyphWidth, visible } from "./text.ts";

/** A whole screen: its rows from the top, and where the person types. */
export interface Frame {
  rows: readonly Line[];
  cursor?: { row: number; column: number } | undefined;
}

const HIDE = "\u001b[?25l";
const SHOW = "\u001b[?25h";
// Terminals that know mode 2026 paint what lies between the two in one go; the others ignore it.
const BEGIN = "\u001b[?2026h";
const END = "\u001b[?2026l";
const PLAIN = /^[\x20-\x7e]*$/;
// Terminals disagree on how wide these are.
const UNSURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{M}|\u200d/u;

/** A row whose every part stands where it belongs, even after a glyph this terminal draws at another width. */
export function encodeRow(line: Line, depth: Depth): string {
  let out = "";
  let column = 0;
  for (const { text, style } of line) {
    const shown = visible(text);
    if (!shown) continue;
    const open = sgr(style, depth);
    const link = linkTarget(style?.link);
    let body = shown;
    if (PLAIN.test(shown)) column += shown.length;
    else {
      body = "";
      for (const glyph of glyphs(shown)) {
        column += glyphWidth(glyph);
        body += UNSURE.test(glyph) ? `${glyph}\u001b[${column + 1}G` : glyph;
      }
    }
    const painted = open ? `${open}${body}\u001b[0m` : body;
    out += link ? `\u001b]8;;${link}\u001b\\${painted}\u001b]8;;\u001b\\` : painted;
  }
  return out;
}

const at = (row: number, column: number): string => `\u001b[${row + 1};${column + 1}H`;

/** Writes only the rows that are not on the screen yet. */
export class Painter {
  private rows: string[] = [];
  private cursor = "";
  private size = "";

  /** The screen was cleared, or something else wrote on it. */
  forget(): void {
    this.rows = [];
    this.cursor = "";
    this.size = "";
  }

  /** The bytes that turn what the screen shows into `frame`; empty when it shows that already. */
  paint(frame: Frame, columns: number, rows: number, depth: Depth): string {
    const size = `${columns}x${rows}`;
    const clear = size === this.size ? "" : "\u001b[0m\u001b[2J";
    if (clear) this.rows = [];
    let body = "";
    const next: string[] = [];
    for (let row = 0; row < rows; row++) {
      // A glyph in the last cell of all would scroll some terminals.
      const line = clip([...(frame.rows[row] ?? [])], row === rows - 1 ? columns - 1 : columns);
      const text = encodeRow(line, depth);
      next.push(text);
      if (text === (this.rows[row] ?? (clear ? "" : undefined))) continue;
      body += `${at(row, 0)}${text}${lineWidth(line) < columns ? "\u001b[K" : ""}`;
    }
    const { cursor } = frame;
    const put = cursor ? `${at(Math.min(rows - 1, cursor.row), Math.min(columns - 1, cursor.column))}${SHOW}` : HIDE;
    if (!clear && !body && put === this.cursor) return "";
    this.rows = next;
    this.cursor = put;
    this.size = size;
    return `${BEGIN}${clear || body ? HIDE : ""}${clear}${body}${put}${END}`;
  }
}
