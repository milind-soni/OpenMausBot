import { isMentionBoundary, isMentionNameContinuation } from "../../../shared/mention-boundary.ts";
import { fit, span, type Line, type Style } from "../../terminal/style.ts";
import { glyphs } from "../../terminal/text.ts";
import type { Theme } from "../../terminal/theme.ts";
import type { Draft } from "./draft.ts";
import { panel } from "./draw.ts";

export interface ComposerLook {
  columns: number;
  theme: Theme;
  /** Rows of text at most. */
  most: number;
  /** No room for edges. */
  tight: boolean;
  /** The words after a / that do something here. */
  commands: readonly string[];
  /** The names an @ reaches here. */
  names: readonly string[];
}

/** The parts of a draft that are more than words: a command at its start, and the names it calls. */
function marked(text: string, { commands, names }: ComposerLook): Array<{ from: number; to: number }> {
  const command = /^\s*\/([\p{L}\p{N}-]+)(?=\s|$)/u.exec(text);
  const parts = command && commands.includes(command[1]!.toLowerCase()) ? [{ from: command[0].length - command[1]!.length - 1, to: command[0].length }] : [];
  const longest = names.length && text.includes("@") ? [...names].sort((a, b) => b.length - a.length) : [];
  for (let at = text.indexOf("@"); longest.length && at >= 0; at = text.indexOf("@", at + 1)) {
    if (!isMentionBoundary(text, at)) continue;
    const rest = text.slice(at + 1);
    const name = longest.find((one) => rest.slice(0, one.length).toLowerCase() === one.toLowerCase() && !isMentionNameContinuation(rest.slice(one.length)));
    if (name) parts.push({ from: at, to: at + 1 + name.length });
  }
  return parts;
}

/** Where the person types: as many rows as the draft takes, up to a limit, with the cursor always among them. */
export function layoutComposer(draft: Draft, look: ComposerLook): { height: number; lines(placeholder: string): Line[]; cursor: { row: number; column: number } } {
  const { columns, theme, most, tight } = look;
  const { editor } = draft;
  const bare = tight && theme.raised.bg === undefined;
  const inside = bare ? columns - 3 : columns - 4;
  const rows = editor.rows(Math.max(1, inside - 1));
  const { row, column } = editor.cursor(Math.max(1, inside - 1), rows);
  draft.top = Math.max(0, Math.min(rows.length - most, row, Math.max(draft.top, row - most + 1)));
  const parts = marked(editor.text, look);
  const drawn = rows.slice(draft.top, draft.top + most).map(({ start, end }): Line => {
    const line: Line = [];
    let at = start;
    for (const glyph of glyphs(editor.text.slice(start, end))) {
      const style: Style | undefined = editor.isHeld(glyph) || parts.some(({ from, to }) => at >= from && at < to) ? theme.accent : undefined;
      const last = line.at(-1);
      if (last && last.style === style) last.text += editor.shown(glyph);
      else line.push(style ? span(editor.shown(glyph), style) : span(editor.shown(glyph)));
      at += glyph.length;
    }
    return line;
  });
  const edge = tight ? 0 : 1;
  const cursor = { row: row - draft.top + edge, column: Math.min(column, inside - 1) + (bare ? 3 : 2) };
  const lines = (placeholder: string): Line[] => {
    const content = editor.text ? drawn : [[span(placeholder, theme.muted)]];
    if (bare) return content.map((line, index): Line => [span(index === 0 ? " › " : "   ", theme.accent), ...fit(line, inside)]);
    const boxed = panel(content, columns, theme);
    return tight ? boxed.slice(1, -1) : boxed;
  };
  return { height: drawn.length + 2 * edge, lines, cursor };
}
