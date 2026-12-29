import type { Key } from "./keys.ts";
import { glyphs, glyphWidth, textWidth } from "./text.ts";

export interface EditorRow { start: number; end: number }

const MOST_UNDOS = 200;
/** Private-use characters, which nobody types: one glyph each, so what they stand for is moved over and deleted whole. */
const FIRST_HELD = 0x100000;
const TAB = "    ";
const wordsIn = new Intl.Segmenter(undefined, { granularity: "word" });

/** Text a person types, and where in it the next letter goes. */
export class Editor {
  text = "";
  /** An index into `text`, never inside a glyph. */
  at = 0;
  private killed = "";
  private goal: number | undefined;
  private undos: Array<{ text: string; at: number }> = [];
  private typing = false;
  private readonly held = new Map<string, { whole: string; shown: string }>();

  get empty(): boolean {
    return this.text === "";
  }

  set(text: string, at = text.length): void {
    this.remember();
    this.text = text;
    this.at = at;
  }

  insert(text: string): void {
    // A run of typed letters is one step back; a space or anything longer begins the next.
    if (!this.typing || text.length > 1 || /\s/.test(text)) this.remember();
    this.text = this.text.slice(0, this.at) + text + this.text.slice(this.at);
    this.at += text.length;
    this.typing = true;
  }

  /** Puts something in as one glyph that shows `shown`: a long paste, a file. */
  hold(whole: string, shown: string): void {
    const glyph = String.fromCodePoint(FIRST_HELD + this.held.size);
    this.held.set(glyph, { whole, shown });
    this.insert(glyph);
  }

  isHeld(glyph: string): boolean {
    return this.held.has(glyph);
  }

  shown(glyph: string): string {
    return glyph === "\t" ? TAB : this.held.get(glyph)?.shown ?? glyph;
  }

  /** The text in order, cut where something is held: that part is what is held, not what shows. */
  get parts(): Array<{ text: string; held: boolean }> {
    if (!this.held.size) return [{ text: this.text, held: false }];
    const parts: Array<{ text: string; held: boolean }> = [];
    for (const glyph of glyphs(this.text)) {
      const held = this.held.get(glyph);
      const last = parts.at(-1);
      if (held) parts.push({ text: held.whole, held: true });
      else if (last && !last.held) last.text += glyph;
      else parts.push({ text: glyph, held: false });
    }
    return parts;
  }

  private width(glyph: string): number {
    return glyph === "\t" || this.held.has(glyph) ? textWidth(this.shown(glyph)) : glyphWidth(glyph);
  }

  private remember(): void {
    this.typing = false;
    this.goal = undefined;
    if (this.undos.at(-1)?.text !== this.text) this.undos.push({ text: this.text, at: this.at });
    if (this.undos.length > MOST_UNDOS) this.undos.shift();
  }

  private undo(): void {
    const before = this.undos.pop();
    if (!before) return;
    this.typing = false;
    this.text = before.text;
    this.at = before.at;
  }

  private left(from = this.at): number {
    return from - (glyphs(this.text.slice(this.lineStart(from), from)).at(-1)?.length ?? Math.min(1, from));
  }

  private right(from = this.at): number {
    return from + (glyphs(this.text.slice(from, Math.max(from + 1, this.lineEnd(from))))[0]?.length ?? 0);
  }

  private lineStart(from = this.at): number {
    return this.text.lastIndexOf("\n", from - 1) + 1;
  }

  private lineEnd(from = this.at): number {
    const end = this.text.indexOf("\n", from);
    return end < 0 ? this.text.length : end;
  }

  private wordLeft(): number {
    let start = 0;
    for (const { index, isWordLike } of wordsIn.segment(this.text.slice(0, this.at))) if (isWordLike) start = index;
    return start;
  }

  private wordRight(): number {
    for (const { index, segment, isWordLike } of wordsIn.segment(this.text)) if (isWordLike && index + segment.length > this.at) return index + segment.length;
    return this.text.length;
  }

  /** Back to the space before it, as a shell does. */
  private spaceLeft(): number {
    let at = this.at;
    while (at > 0 && /\s/.test(this.text[at - 1]!)) at--;
    while (at > 0 && !/\s/.test(this.text[at - 1]!)) at--;
    return at;
  }

  private remove(from: number, to: number, keep = false): void {
    if (from === to) return;
    this.remember();
    if (keep) this.killed = this.text.slice(from, to);
    this.text = this.text.slice(0, from) + this.text.slice(to);
    this.at = from;
  }

  private go(to: number): void {
    this.at = to;
    this.goal = undefined;
    this.typing = false;
  }

  /** Takes a key that writes, deletes or moves along the text; false when it means nothing here. */
  key(key: Key): boolean {
    const word = key.ctrl || key.alt;
    switch (key.name) {
      case "left": this.go(word ? this.wordLeft() : this.left()); return true;
      case "right": this.go(word ? this.wordRight() : this.right()); return true;
      case "home": this.go(this.lineStart()); return true;
      case "end": this.go(this.lineEnd()); return true;
      case "backspace": this.remove(word ? this.wordLeft() : this.left(), this.at, word); return true;
      case "delete": this.remove(this.at, word ? this.wordRight() : this.right(), word); return true;
      default:
    }
    if (key.ctrl) return this.shellKey(key.name);
    if (key.alt) {
      switch (key.name) {
        case "b": this.go(this.wordLeft()); return true;
        case "f": this.go(this.wordRight()); return true;
        case "d": this.remove(this.at, this.wordRight(), true); return true;
        default: return false;
      }
    }
    if (key.text === undefined) return false;
    this.insert(key.text);
    return true;
  }

  /** What Ctrl does in a shell's own line. */
  private shellKey(name: string): boolean {
    switch (name) {
      case "a": this.go(this.lineStart()); return true;
      case "e": this.go(this.lineEnd()); return true;
      case "b": this.go(this.left()); return true;
      case "f": this.go(this.right()); return true;
      case "h": this.remove(this.left(), this.at); return true;
      case "d": this.remove(this.at, this.right()); return true;
      case "w": this.remove(this.spaceLeft(), this.at, true); return true;
      case "u": this.remove(this.lineStart() === this.at ? this.left() : this.lineStart(), this.at, true); return true;
      case "y": if (this.killed) this.insert(this.killed); return true;
      case "_": this.undo(); return true;
      default: return false;
    }
  }

  /** The rows the text takes at this width. A space that ends a row may stand past its edge. */
  rows(columns: number): EditorRow[] {
    const rows: EditorRow[] = [];
    let lineAt = 0;
    for (const line of this.text.split("\n")) {
      let start = lineAt;
      let at = lineAt;
      let used = 0;
      let space = -1;
      for (const glyph of glyphs(line)) {
        const width = this.width(glyph);
        if (used + width > columns && glyph !== " " && at > start) {
          const next = space > start ? space : at;
          rows.push({ start, end: next });
          start = next;
          space = -1;
          used = glyphs(this.text.slice(start, at)).reduce((sum, one) => sum + this.width(one), 0);
        }
        used += width;
        at += glyph.length;
        if (glyph === " ") space = at;
      }
      rows.push({ start, end: at });
      lineAt += line.length + 1;
    }
    return rows;
  }

  private rowOf(rows: readonly EditorRow[]): number {
    const at = rows.findLastIndex((row) => row.start <= this.at);
    return Math.max(0, at);
  }

  private columnIn(row: EditorRow, to = this.at): number {
    return glyphs(this.text.slice(row.start, to)).reduce((sum, glyph) => sum + this.width(glyph), 0);
  }

  cursor(columns: number, rows = this.rows(columns)): { row: number; column: number } {
    const row = this.rowOf(rows);
    return { row, column: this.columnIn(rows[row]!) };
  }

  /** One row up or down, keeping the column; false at the first or last one. */
  move(by: -1 | 1, columns: number): boolean {
    const rows = this.rows(columns);
    const from = this.rowOf(rows);
    const to = rows[from + by];
    if (!to) return false;
    const goal = this.goal ?? this.columnIn(rows[from]!);
    let at = to.start;
    let used = 0;
    for (const glyph of glyphs(this.text.slice(to.start, to.end))) {
      if (used + this.width(glyph) > goal) break;
      used += this.width(glyph);
      at += glyph.length;
    }
    // The end of a wrapped row is the beginning of the next.
    if (at === to.end && rows[from + by + 1]?.start === at) at = this.left(at);
    this.go(at);
    this.goal = goal;
    return true;
  }
}
