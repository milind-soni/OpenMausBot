import { glyphs, glyphWidth, textWidth, visible } from "./text.ts";

/** The terminal's own palette by name, so it follows the person's theme, or one exact colour as 0xRRGGBB. */
export type Colour = "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "grey" | number;

export interface Style {
  fg?: Colour;
  bg?: Colour;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  inverse?: true;
  /** An http(s) or mailto address the terminal opens. */
  link?: string;
}

export interface Span { text: string; style?: Style }
export type Line = Span[];

/** Bits of colour, as `WriteStream.getColorDepth` counts them; 1 is none. */
export type Depth = 1 | 4 | 8 | 24;

export const span = (text: string, style?: Style): Span => (style ? { text, style } : { text });
export const lineWidth = (line: Line): number => line.reduce((sum, part) => sum + textWidth(part.text), 0);
export const lineText = (line: Line): string => line.map((part) => part.text).join("");
export const restyle = (line: Line, style: Style): Line => line.map((part) => ({ text: part.text, style: { ...style, ...part.style } }));

const NAMED: Record<Exclude<Colour, number>, number> = { red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, grey: 8 };
const ANSI16 = [0x000000, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5, 0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xffffff];
const CUBE = [0, 95, 135, 175, 215, 255];

export const channels = (rgb: number): [number, number, number] => [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255];
const distance = (a: number, b: number): number => {
  const [ar, ag, ab] = channels(a);
  const [br, bg, bb] = channels(b);
  return 2 * (ar - br) ** 2 + 4 * (ag - bg) ** 2 + 3 * (ab - bb) ** 2;
};
const nearest = (value: number, steps: readonly number[]) => steps.reduce((best, step, at) => (Math.abs(step - value) < Math.abs(steps[best]! - value) ? at : best), 0);

function to256(rgb: number): number {
  const [r, g, b] = channels(rgb);
  const [ri, gi, bi] = [nearest(r, CUBE), nearest(g, CUBE), nearest(b, CUBE)];
  const cube = (CUBE[ri]! << 16) | (CUBE[gi]! << 8) | CUBE[bi]!;
  const step = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const level = 8 + step * 10;
  const grey = (level << 16) | (level << 8) | level;
  return distance(rgb, grey) < distance(rgb, cube) ? 232 + step : 16 + 36 * ri + 6 * gi + bi;
}

const to16 = (rgb: number): number => ANSI16.reduce((best, candidate, at) => (distance(rgb, candidate) < distance(rgb, ANSI16[best]!) ? at : best), 0);

function colourCode(colour: Colour, ground: "fg" | "bg", depth: Depth): string {
  const extended = ground === "fg" ? 38 : 48;
  if (typeof colour === "number" && depth === 24) return `${extended};2;${channels(colour).join(";")}`;
  if (typeof colour === "number" && depth === 8) return `${extended};5;${to256(colour)}`;
  const index = typeof colour === "number" ? to16(colour) : NAMED[colour];
  return String((ground === "fg" ? 30 : 40) + (index < 8 ? index : 60 + index - 8));
}

export function sgr(style: Style | undefined, depth: Depth): string {
  if (!style) return "";
  const codes = [
    style.bold && "1", style.dim && "2", style.italic && "3", style.underline && "4", style.inverse && "7", style.strike && "9",
    style.fg !== undefined && depth > 1 && colourCode(style.fg, "fg", depth),
    style.bg !== undefined && depth > 1 && colourCode(style.bg, "bg", depth),
  ].filter(Boolean);
  return codes.length ? `\u001b[${codes.join(";")}m` : "";
}

/** The address as OSC 8 takes it, or none: only a web or mail address, in printable ASCII, and without a name and password, which a window may show in place of the host. */
export function linkTarget(url: string | undefined): string | undefined {
  if (!url || url.length > 2_000 || !/^(?:https?:\/\/|mailto:)[\x21-\x7e]+$/i.test(url)) return undefined;
  const read = URL.parse(url);
  return read && !read.username && !read.password ? url : undefined;
}

export function encode(line: Line, depth: Depth): string {
  let out = "";
  for (const { text, style } of line) {
    const shown = visible(text);
    if (!shown) continue;
    const open = sgr(style, depth);
    const link = linkTarget(style?.link);
    const painted = open ? `${open}${shown}\u001b[0m` : shown;
    out += link ? `\u001b]8;;${link}\u001b\\${painted}\u001b]8;;\u001b\\` : painted;
  }
  return out;
}

interface Cell { glyph: string; width: number; style: Style | undefined }

function cellsOf(line: Line): Cell[] {
  const cells: Cell[] = [];
  for (const part of line) for (const glyph of glyphs(visible(part.text))) cells.push({ glyph, width: glyphWidth(glyph), style: part.style });
  return cells;
}

function spansOf(cells: readonly Cell[]): Line {
  const line: Line = [];
  for (const cell of cells) {
    const last = line.at(-1);
    if (last && last.style === cell.style) last.text += cell.glyph;
    else line.push(span(cell.glyph, cell.style));
  }
  return line;
}

/** At most `columns` wide, ending in … when something was cut. */
export function clip(line: Line, columns: number): Line {
  if (columns <= 0) return [];
  if (lineWidth(line) <= columns) return line;
  const kept: Cell[] = [];
  let used = 0;
  for (const cell of cellsOf(line)) {
    if (used + cell.width > columns - 1) break;
    kept.push(cell);
    used += cell.width;
  }
  kept.push({ glyph: "…", width: 1, style: kept.at(-1)?.style });
  return spansOf(kept);
}

export function pad(line: Line, columns: number, style?: Style): Line {
  const missing = columns - lineWidth(line);
  return missing > 0 ? [...line, span(" ".repeat(missing), style)] : line;
}

export const fit = (line: Line, columns: number, style?: Style): Line => pad(clip(line, columns), columns, style);

/** The part of a line between two columns; a wide glyph the edge goes through becomes a space. */
export function cut(line: Line, from: number, to = Infinity): Line {
  const kept: Cell[] = [];
  let column = 0;
  for (const cell of cellsOf(line)) {
    const end = column + cell.width;
    if (column >= from && end <= to) kept.push(cell);
    else if (end > from && column < to) kept.push({ glyph: " ", width: 1, style: cell.style });
    column = end;
  }
  return spansOf(kept);
}

/** `top` laid over `line` from a column on; what it does not cover stays where it was. */
export const over = (line: Line, column: number, top: Line): Line => [...fit(cut(line, 0, column), column), ...top, ...cut(line, column + lineWidth(top))];

const breaksAfter = (cells: readonly Cell[], at: number): boolean =>
  (cells[at]!.glyph === "/" || cells[at]!.glyph === "-") && /[\p{L}\p{N}]/u.test(cells[at - 1]?.glyph ?? "");

/** Wraps at spaces, between wide characters and after a / or - inside a word; a longer word is cut. */
export function wrap(line: Line, columns: number): Line[] {
  if (columns < 1) return [];
  const cells = cellsOf(line);
  const rows: Line[] = [];
  let start = 0;
  let used = 0;
  let cut: { end: number; next: number } | null = null;
  for (let at = 0; at < cells.length; at++) {
    const cell = cells[at]!;
    if (cell.width === 2 && at > start) cut = { end: at, next: at };
    if (used + cell.width > columns && at > start) {
      const { end, next } = cell.glyph === " " ? { end: at, next: at + 1 } : cut ?? { end: at, next: at };
      let last = end;
      while (last > start && cells[last - 1]!.glyph === " ") last--;
      rows.push(spansOf(cells.slice(start, last)));
      start = next;
      cut = null;
      used = 0;
      for (let index = start; index < at; index++) used += cells[index]!.width;
      if (start > at) continue;
    }
    used += cell.width;
    if (cell.glyph === " ") cut = { end: at, next: at + 1 };
    else if (cell.width === 2 || breaksAfter(cells, at)) cut = { end: at + 1, next: at + 1 };
  }
  rows.push(spansOf(cells.slice(start)));
  return rows;
}

/** Wrapped, the first row after `first` and the others after `rest`. */
export function hang(first: Line, rest: Line, line: Line, columns: number): Line[] {
  return wrap(line, Math.max(1, columns - lineWidth(first))).map((row, at) => [...(at === 0 ? first : rest), ...row]);
}
