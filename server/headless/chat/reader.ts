import type { Line } from "../../terminal/style.ts";

/** A text that may be longer than its place: which part shows, and whether all of it was on the screen. */
export class Reader {
  /** Every row was on the screen. */
  whole = false;
  private rows: readonly Line[] = [];
  private height = 1;
  private top = 0;
  private seen = 0;

  /** Never further down than a screenful, so no row is passed over. */
  scroll(by: number): void {
    const { height } = this;
    this.top = by === -Infinity ? 0 : Math.max(0, Math.min(this.rows.length - height, this.top + Math.max(-height, Math.min(height, by))));
  }

  page(by: -1 | 1): void {
    this.scroll(by * this.height);
  }

  /** The rows that show, with the ones of `at` among them. The same rows have to be the same array. */
  show(rows: readonly Line[], height: number, at?: { from: number; to: number }, reflow: "restart" | "keep" = "restart"): readonly Line[] {
    if (rows !== this.rows) {
      if (reflow === "restart") this.top = 0;
      this.seen = 0;
    }
    this.rows = rows;
    this.height = Math.max(1, height);
    if (at) this.top = Math.min(at.from, Math.max(this.top, at.to - this.height));
    this.scroll(0);
    return rows.slice(this.top, this.top + this.height);
  }

  get completes(): boolean {
    return this.whole || (this.top <= this.seen && this.top + this.height >= this.rows.length);
  }

  markRead(): void {
    this.whole = this.completes;
    if (this.top <= this.seen) this.seen = Math.max(this.seen, this.top + this.height);
  }

  /** How many rows there are before and after the ones that show. */
  get hidden(): { above: number; below: number } {
    return { above: this.top, below: Math.max(0, this.rows.length - this.top - this.height) };
  }
}
