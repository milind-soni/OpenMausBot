import { clip, fit, span, type Line } from "../../terminal/style.ts";
import type { Theme } from "../../terminal/theme.ts";
import { panel } from "./draw.ts";

const KEYS: ReadonlyArray<readonly [key: string, does: string] | null> = [
  ["Enter", "send"],
  ["Tab", "answer what a bot asks, or send after this turn"],
  ["Ctrl+J", "new line; also Shift+Enter or Alt+Enter"],
  ["Ctrl+P  Ctrl+N", "what you sent before; a queued line comes back"],
  ["Esc  Esc", "stop"],
  ["/  @", "commands and skills, bots"],
  null,
  ["Ctrl+K", "go to a bot, a group chat or a conversation"],
  ["Alt+↑  Alt+↓", "the next one in the list"],
  ["Ctrl+T", "new conversation"],
  ["Ctrl+\\", "show or hide the list"],
  null,
  ["↑ ↓  PgUp PgDn", "scroll; Esc goes back to the end"],
  ["Ctrl+O", "show or fold the steps a bot took"],
  ["Ctrl+L", "draw the screen again"],
  ["Ctrl+C  Ctrl+C", "leave; your bots keep working"],
];
const NAMES = 16;
const WIDEST = 74;

export function keysPanel(columns: number, rows: number, theme: Theme): { lines: Line[]; width: number; cursor: undefined } {
  const width = Math.min(WIDEST, columns - 4);
  const lines = KEYS.map((row): Line => (row ? clip([...fit([span(row[0], theme.strong)], NAMES), span("  "), span(row[1])], width - 4) : []));
  return { lines: panel(rows < lines.length + 4 ? lines.filter((line) => line.length).slice(0, Math.max(1, rows - 2)) : lines, width, theme), width, cursor: undefined };
}
