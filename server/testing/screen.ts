import { glyphs, glyphWidth } from "../terminal/text.ts";

interface Cell { glyph: string; style: string; link: string }

const BLANK: Cell = { glyph: " ", style: "", link: "" };
const ESC = "\u001b";
const CONTROL = /\p{Cc}/u;
const STRING_END = new RegExp(`\u0007|${ESC}\\\\`);
const SEQUENCE = new RegExp(`^${ESC}\\[([<=>?]?)([\\d;:]*)([ -/]*)([@-~])`);
const UNFINISHED = new RegExp(`^${ESC}\\[[<=>?]?[\\d;:]*[ -/]*$`);

/** What a person sees after some bytes reach their terminal: xterm's rules, for the sequences this code writes. An
 * unknown one throws. */
export class Screen {
  columns: number;
  rows: number;
  cursor = { row: 0, column: 0 };
  cursorShown = true;
  /** Private modes switched on, such as 1049 for the alternate screen. */
  readonly modes = new Set<number>();
  private readonly kept = new Map<number, boolean>();
  title = "";
  /** How often a glyph did not fit its row and went on in the next. */
  wrapped = 0;
  private cells: Cell[][];
  private saved: Cell[][] | null = null;
  /** The last column was just written: the next glyph goes to the row below. */
  private full = false;
  private style = "";
  private link = "";
  private rest = "";

  constructor(columns: number, rows: number) {
    this.columns = columns;
    this.rows = rows;
    this.cells = this.empty();
  }

  private empty(): Cell[][] {
    return Array.from({ length: this.rows }, () => Array.from({ length: this.columns }, () => BLANK));
  }

  /** The rows as text, without the blanks at the end of each. */
  lines(): string[] {
    return this.cells.map((row) => row.map((cell) => cell.glyph).join("").trimEnd());
  }

  text(): string {
    return this.lines().join("\n").trimEnd();
  }

  styleAt(row: number, column: number): string {
    return this.cells[row]![column]!.style;
  }

  linkAt(row: number, column: number): string {
    return this.cells[row]![column]!.link;
  }

  /** A new size as a terminal in the alternate screen takes it: cut or grown, nothing flows. */
  resize(columns: number, rows: number): void {
    const before = this.cells;
    this.columns = columns;
    this.rows = rows;
    this.cells = this.empty().map((row, at) => row.map((cell, column) => before[at]?.[column] ?? cell));
    this.cursor = { row: Math.min(this.cursor.row, rows - 1), column: Math.min(this.cursor.column, columns - 1) };
    this.full = false;
  }

  write(bytes: string): void {
    let text = this.rest + bytes;
    this.rest = "";
    while (text) {
      const at = text.search(CONTROL);
      if (at !== 0) {
        for (const glyph of glyphs(at < 0 ? text : text.slice(0, at))) this.put(glyph);
        text = at < 0 ? "" : text.slice(at);
        continue;
      }
      if (text[0] !== ESC) {
        this.control(text[0]!);
        text = text.slice(1);
        continue;
      }
      const taken = this.escape(text);
      if (!taken) {
        this.rest = text;
        return;
      }
      text = text.slice(taken);
    }
  }

  private put(glyph: string): void {
    const width = glyphWidth(glyph);
    if (width === 0) return;
    if (this.full || this.cursor.column + width > this.columns) {
      this.wrapped++;
      this.cursor.column = 0;
      this.down();
    }
    const row = this.cells[this.cursor.row]!;
    row[this.cursor.column] = { glyph, style: this.style, link: this.link };
    if (width === 2) row[this.cursor.column + 1] = { glyph: "", style: this.style, link: this.link };
    this.full = this.cursor.column + width >= this.columns;
    this.cursor.column = Math.min(this.columns - 1, this.cursor.column + width);
  }

  private down(): void {
    this.full = false;
    if (this.cursor.row < this.rows - 1) this.cursor.row++;
    else {
      this.cells.shift();
      this.cells.push(Array.from({ length: this.columns }, () => BLANK));
    }
  }

  private control(byte: string): void {
    if (byte === "\r") {
      this.cursor.column = 0;
      this.full = false;
    } else if (byte === "\n") {
      this.cursor.column = 0;
      this.down();
    } else if (byte !== "\u0007") throw new Error(`control byte ${byte.charCodeAt(0)}`);
  }

  /** How many characters the sequence took, or 0 when its end is not here yet. */
  private escape(text: string): number {
    if (text.length < 2) return 0;
    if (text[1] === "]") {
      const end = STRING_END.exec(text);
      if (!end) return 0;
      const said = text.slice(2, end.index);
      if (said.startsWith("8;")) this.link = said.slice(said.indexOf(";", 2) + 1);
      else if (/^[02];/.test(said)) this.title = said.slice(2);
      else if (!/^(?:9|10|11|52|777);/.test(said)) throw new Error(`OSC ${JSON.stringify(said)}`);
      return end.index + end[0].length;
    }
    const match = SEQUENCE.exec(text);
    if (!match) {
      if (UNFINISHED.test(text)) return 0;
      throw new Error(`escape ${JSON.stringify(text.slice(0, 12))}`);
    }
    const [whole, mark, raw, , final] = match;
    this.sequence(mark!, raw!, final!);
    return whole.length;
  }

  private sequence(mark: string, raw: string, final: string): void {
    const values = raw.split(/[;:]/).map((value) => (value ? Number(value) : undefined));
    const by = Math.max(1, values[0] ?? 1);
    if (mark === "?" && "hlsr".includes(final)) {
      for (const mode of values) {
        if (final === "s") this.kept.set(mode!, this.modes.has(mode!));
        else this.mode(mode!, final === "h" || (final === "r" && this.kept.get(mode!) === true));
      }
      return;
    }
    if (mark) return;
    if (final !== "m") this.full = this.full && final === "K";
    switch (final) {
      case "m": this.style = raw === "" || raw === "0" ? "" : this.style ? `${this.style};${raw}` : raw; return;
      case "A": this.cursor.row = Math.max(0, this.cursor.row - by); return;
      case "B": this.cursor.row = Math.min(this.rows - 1, this.cursor.row + by); return;
      case "C": this.cursor.column = Math.min(this.columns - 1, this.cursor.column + by); return;
      case "D": this.cursor.column = Math.max(0, this.cursor.column - by); return;
      case "G": this.cursor.column = Math.min(this.columns - 1, by - 1); return;
      case "H": this.cursor = { row: Math.min(this.rows, by) - 1, column: Math.min(this.columns, Math.max(1, values[1] ?? 1)) - 1 }; return;
      case "K": this.erase(this.cursor.row, raw === "2" || raw === "1" ? 0 : this.cursor.column, raw === "1" ? this.cursor.column + 1 : this.columns); return;
      case "J":
        if (raw === "2") this.cells = this.empty();
        else {
          this.erase(this.cursor.row, this.cursor.column, this.columns);
          for (let row = this.cursor.row + 1; row < this.rows; row++) this.erase(row, 0, this.columns);
        }
        return;
      case "c": case "t": return;
      default: throw new Error(`CSI ${raw}${final}`);
    }
  }

  private erase(row: number, from: number, to: number): void {
    for (let column = from; column < to; column++) this.cells[row]![column] = { ...BLANK, style: this.style };
  }

  private mode(mode: number, on: boolean): void {
    if (mode === 25) this.cursorShown = on;
    else if (mode === 7) return;
    else if (on) this.modes.add(mode);
    else this.modes.delete(mode);
    if (mode !== 1049) return;
    if (on) this.saved = this.cells;
    this.cells = on ? this.empty() : this.saved ?? this.empty();
  }
}
