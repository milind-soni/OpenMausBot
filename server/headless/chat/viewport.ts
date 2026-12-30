import type { Line } from "../../terminal/style.ts";
import type { Block } from "../transcript.ts";

/** The row at the top of the window, by the block it belongs to, so it stays there when rows come or go around it. */
export interface Anchor {
  id: string;
  line: number;
  /** Where it was, for when the block is gone: a reply that arrives becomes a message of its own. */
  row: number;
}

export interface Rows {
  lines: readonly Line[];
  blocks: ReadonlyArray<{ id: string; start: number }>;
}

/** The blocks one under the other, an empty row between two. */
export function stacked(blocks: readonly Block[]): Rows {
  const lines: Line[] = [];
  const starts: Array<{ id: string; start: number }> = [];
  for (const block of blocks) {
    if (lines.length) lines.push([]);
    starts.push({ id: block.id, start: lines.length });
    for (const line of block.lines) lines.push(line);
  }
  return { lines, blocks: starts };
}

const lastTop = (rows: Rows, height: number): number => Math.max(0, rows.lines.length - height);

/** The first row to show; without an anchor, the one that puts the end at the bottom. */
export function topOf(rows: Rows, height: number, anchor: Anchor | null): number {
  const last = lastTop(rows, height);
  if (!anchor) return last;
  const start = rows.blocks.find((block) => block.id === anchor.id)?.start;
  return Math.max(0, Math.min(last, start === undefined ? anchor.row : start + anchor.line));
}

/** What keeps `top` where it is; nothing at the end, which is followed as it grows. */
export function anchorAt(rows: Rows, height: number, top: number): Anchor | null {
  if (top >= lastTop(rows, height)) return null;
  const row = Math.max(0, top);
  const block = rows.blocks.findLast(({ start }) => start <= row);
  return block ? { id: block.id, line: row - block.start, row } : null;
}
