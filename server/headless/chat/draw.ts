import { face, sharedFace } from "../../terminal/faces.ts";
import { clip, cut, fit, lineWidth, pad, restyle, span, type Line, type Style } from "../../terminal/style.ts";
import { mix, type Theme } from "../../terminal/theme.ts";
import { moodOf } from "../roster.ts";
import type { Listed, SidebarRow } from "./places.ts";

export const faceOf = ({ kind, colours, state }: Pick<Listed, "colours" | "state"> & { kind?: Listed["kind"] }, tick = 0): Line =>
  (kind === "room" || colours.length > 1 ? sharedFace(colours, moodOf(state), tick) : face(colours[0]!, moodOf(state), tick));

/** Words at the left and at the right end of a row; the right ones stay when both do not fit. */
export function ends(left: Line, right: Line, columns: number): Line {
  const taken = lineWidth(right);
  return taken ? [...fit(left, Math.max(0, columns - taken)), ...right] : clip(left, columns);
}

const statusMark = ({ state, unread }: Pick<Listed, "state" | "unread">, theme: Theme): Line => {
  if (state === "waiting on you") return [span("●", theme.warn)];
  if (state === "failed") return [span("✗", theme.bad)];
  if (unread) return [span("●", theme.accent)];
  return state === "working" || state === "waiting on teammates" ? [span("···", theme.muted)] : [];
};

const CHAT_INDENT = 6;

function sidebarLine(row: SidebarRow, columns: number, { theme, tick, watching }: SidebarLook): Line {
  if (row.kind === "gap") return [];
  if (row.kind === "title") return clip([span(` ${row.title}`, theme.muted)], columns);
  const { here } = row;
  // What the person is looking at is not news.
  const listed = here === "yes" && watching ? { ...row.listed, unread: false } : row.listed;
  const chat = listed.kind === "chat";
  const known = theme.selected.bg !== undefined;
  const strong = here !== "no" || listed.unread || listed.state === "waiting on you";
  const name = span(listed.name, strong ? theme.strong : listed.state === "paused" || (chat && here === "no") ? theme.muted : undefined);
  const lead: Line = chat ? [span(" ".repeat(CHAT_INDENT - 2)), here === "yes" && !known ? span("› ", theme.accent) : span("  ")]
    : [here === "yes" && !known ? span("›", theme.accent) : span(" "), ...faceOf(listed, tick), span(" ")];
  const mark = statusMark(listed, theme);
  const line = ends([...lead, name], mark.length ? [span(" "), ...mark, span(" ")] : [span(" ")], columns);
  return here === "yes" && known ? restyle(line, theme.selected) : line;
}

export interface SidebarLook { columns: number; height: number; above: number; theme: Theme; tick: number; label: string; watching: boolean }

/** Every bot and room, on a ground of its own or behind a thin rule; a list too long for the window keeps the open one in it. */
export function sidebarLines(rows: readonly SidebarRow[], look: SidebarLook): Line[] {
  const { columns, height, above, theme, label } = look;
  const known = theme.block.bg !== undefined;
  const width = known ? columns : columns - 1;
  const room = height - above - 2;
  const at = Math.max(0, rows.findIndex((row) => row.kind === "listed" && row.here === "yes"));
  const from = around(rows.length, at, room);
  const lines: Line[] = [...Array.from({ length: above }, (): Line => []), clip([span(` ${label}`, theme.strong)], width), [], ...rows.slice(from, from + room).map((row) => sidebarLine(row, width, look))];
  return Array.from({ length: height }, (_, index) => {
    const line = pad(lines[index] ?? [], width);
    return known ? restyle(line, theme.block) : [...line, span("│", theme.rule)];
  });
}

/** Lines on a ground of their own with soft edges, or in a thin frame where the terminal's ground is unknown. */
export function panel(lines: readonly Line[], columns: number, theme: Theme): Line[] {
  const { bg } = theme.raised;
  const inside = columns - 4;
  if (bg === undefined) {
    const rule = (left: string, right: string): Line => [span(`${left}${"─".repeat(columns - 2)}${right}`, theme.rule)];
    return [rule("╭", "╮"), ...lines.map((line): Line => [span("│ ", theme.rule), ...fit(line, inside), span(" │", theme.rule)]), rule("╰", "╯")];
  }
  const edge = (glyph: string): Line => [span(glyph.repeat(columns), { fg: bg })];
  return [edge("▄"), ...lines.map((line) => restyle([span("  "), ...fit(line, inside), span("  ")], theme.raised)), edge("▀")];
}

/** Where a list of `count` rows begins to show when only `most` fit, with the chosen one near the middle. */
export const around = (count: number, at: number, most: number): number => Math.max(0, Math.min(count - most, at - Math.floor(most / 2)));

/** One row of a list to choose from. Its first column is free for the mark of the chosen one. */
export function choiceLine(line: Line, here: boolean, columns: number, theme: Theme): Line {
  const shown = clip(line, columns);
  if (!here) return shown;
  return theme.selected.bg === undefined ? [span("›", theme.accent), ...cut(shown, 1)] : restyle(pad(shown, columns), theme.selected);
}

/** What keys do, as many as there is room for. */
export function hintLine(hints: ReadonlyArray<readonly [key: string, does: string]>, columns: number, theme: Theme): Line {
  const line: Line = [];
  for (const [key, does] of hints) {
    const part = [span(line.length ? "   " : ""), span(key), span(` ${does}`, theme.muted)];
    if (lineWidth(line) + lineWidth(part) > columns) break;
    line.push(...part);
  }
  return line;
}

/** Lines in the middle of a space, a little above its centre. */
export function centred(lines: readonly Line[], columns: number, height: number): Line[] {
  const above = Math.max(0, Math.floor((height - lines.length) * 0.4));
  return [...Array.from({ length: above }, (): Line => []), ...lines.map((line): Line => {
    const shown = clip([...line], columns);
    return [span(" ".repeat(Math.max(0, Math.floor((columns - lineWidth(shown)) / 2)))), ...shown];
  })];
}

/** What is behind an open panel steps back, each colour towards the ground. */
export function quieted(line: Line, { ground, muted }: Theme): Line {
  if (ground === undefined) return line.map(({ text, style: { bold: _bold, ...style } = {} }) => span(text, { ...style, ...muted }));
  const back = (colour: Style["fg"], otherwise: Style["fg"]) => (typeof colour === "number" ? mix(colour, ground, 0.6) : otherwise);
  return line.map(({ text, style: { bold: _bold, fg, bg, ...style } = {} }) => span(text, { ...style, ...withColour("fg", back(fg, muted.fg)), ...withColour("bg", back(bg, bg)) }));
}

const withColour = (which: "fg" | "bg", colour: Style["fg"]): Style => (colour === undefined ? {} : { [which]: colour });
