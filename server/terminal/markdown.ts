import type { Nodes, PhrasingContent, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { highlight } from "./highlight.ts";
import { clip, hang, lineText, lineWidth, pad, restyle, span, wrap, type Line, type Style } from "./style.ts";
import { glyphs, glyphWidth, plainLines, textWidth } from "./text.ts";
import type { Theme } from "./theme.ts";

const EXTENSIONS = { extensions: [gfm({ singleTilde: false })], mdastExtensions: [gfmFromMarkdown()] };
const MIN_COLUMN = 6;
const GAP = "  ";
/** Characters of an address beside the words of a link. */
const ADDRESS = 48;
/** Columns that a list or a quote leaves its words; one that has no room for that is shown as it was written. */
const MIN_ROOM = 12;

interface Context { theme: Theme; definitions: Map<string, string>; text: string }

const bare = (address: string): string => address.replace(/^(?:https?:\/\/|mailto:)/i, "").replace(/\/$/, "");

/** Where an address leads, as a browser reads it, and the rest as it is written. */
function parted(url: string): [to: string, rest: string] {
  const read = URL.parse(url);
  if (read?.protocol === "mailto:") return [read.pathname, read.search];
  if (!read?.host) return ["", bare(url)];
  return [/^https?:$/.test(read.protocol) ? read.host : `${read.protocol}//${read.host}`, url.replace(/^[a-z][\w+.-]*:[\\/]*[^\\/?#]*/i, "").replace(/\/$/, "")];
}

/** The address a link goes to, short: never hidden behind its words, and where it leads is never cut. */
function shortAddress(url: string): string {
  const [host, rest] = parted(url);
  const to = host.replace(/^www\./, "");
  const room = Math.max(1, ADDRESS - to.length);
  return to + (rest.length > room ? `${rest.slice(0, room - 1)}…` : rest);
}

function linked(given: Line, url: string, { theme }: Context): Line {
  const words = lineText(given).trim() ? given : [span(url)];
  const shown = restyle(words, { ...theme.link, link: url });
  const same = bare(lineText(words).trim()) === bare(url) && bare(url).toLowerCase().startsWith(parted(url)[0].toLowerCase());
  return same ? shown : [...shown, span(` (${shortAddress(url)})`, theme.muted)];
}

function inline(nodes: readonly PhrasingContent[], style: Style, context: Context): Line {
  return nodes.flatMap((node): Line => {
    switch (node.type) {
      case "text": return [span(node.value, style)];
      case "strong": return inline(node.children, { ...style, bold: true }, context);
      case "emphasis": return inline(node.children, { ...style, italic: true }, context);
      case "delete": return inline(node.children, { ...style, strike: true }, context);
      case "inlineCode": return [span(node.value, { ...style, ...context.theme.code })];
      case "break": return [span("\n")];
      case "html": return /^<br\s*\/?>$/i.test(node.value) ? [span("\n")] : [span(node.value, style)];
      case "link": return linked(inline(node.children, style, context), node.url, context);
      case "linkReference": {
        const url = context.definitions.get(node.identifier);
        return url ? linked(inline(node.children, style, context), url, context) : inline(node.children, style, context);
      }
      case "image": return [span(`▣ ${node.alt?.trim() || shortAddress(node.url)}`, { ...style, ...context.theme.muted })];
      case "imageReference": return [span(`▣ ${node.alt?.trim() || node.identifier}`, { ...style, ...context.theme.muted })];
      case "footnoteReference": return [span(`[${node.identifier}]`, context.theme.muted)];
      default: return [];
    }
  });
}

/** Splits at the line breaks inside the spans. */
function split(line: Line): Line[] {
  const rows: Line[] = [[]];
  for (const part of line) {
    plainLines(part.text).forEach((text, at) => {
      if (at > 0) rows.push([]);
      if (text) rows.at(-1)!.push(span(text, part.style));
    });
  }
  return rows;
}

const flow = (line: Line, columns: number): Line[] => split(line).flatMap((row) => wrap(row, columns));

function codeBlock(value: string, language: string, columns: number, { theme }: Context): Line[] {
  const ground = theme.block;
  const inner = Math.max(1, columns - 2);
  const rows = plainLines(value).flatMap((text) => wrap(highlight(text, language, theme), inner));
  const label = language ? [clip([span(language, theme.muted)], inner)] : [];
  return [...label, ...rows].map((row) => {
    const line = [span(" ", ground), ...restyle(row, ground)];
    return ground.bg === undefined ? line : pad(line, columns, ground);
  });
}

/** Each column gets what it needs; when they don't all fit, the widest give way first. */
function columnWidths(natural: readonly number[], room: number): number[] {
  const widths = [...natural];
  while (widths.reduce((sum, width) => sum + width, 0) > room) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest]! <= MIN_COLUMN) break;
    widths[widest]!--;
  }
  return widths;
}

function table(node: Table, columns: number, context: Context): Line[] {
  const { theme } = context;
  const rows = node.children.map((row, at) => row.children.map((cell) => inline(cell.children, at === 0 ? theme.strong : {}, context)));
  const count = Math.max(...rows.map((row) => row.length));
  const natural = Array.from({ length: count }, (_, column) => Math.max(1, ...rows.map((row) => Math.max(0, ...split(row[column] ?? []).map(lineWidth)))));
  const room = columns - GAP.length * (count - 1);
  if (room < count * MIN_COLUMN && natural.reduce((sum, width) => sum + width, 0) > room) {
    const [head = [], ...body] = rows;
    const indentWidth = Math.min(2, Math.max(0, columns - 2));
    const indent = indentWidth > 0 ? [span(" ".repeat(indentWidth))] : [];
    return body.flatMap((row, at) => [
      ...(at > 0 ? [[]] : []),
      ...row.flatMap((cell, column) => {
        const label = split(head[column] ?? []).flatMap((line, index) => [...(index > 0 ? [span(" ")] : []), ...line]);
        const heading = [...label, span(":", theme.muted)];
        const prefix = [...heading, span(" ", theme.muted)];
        const cellLines = split(cell);
        const firstLineHasWideGlyph = cellLines[0]?.some(({ text }) => glyphs(text).some((glyph) => glyphWidth(glyph) === 2));
        const labelOnOwnLine = lineWidth(prefix) + (firstLineHasWideGlyph ? 2 : 1) > columns;
        if (labelOnOwnLine && cell.length === 0) return wrap(heading, columns).map((line) => clip(line, columns));

        const values = cellLines.flatMap((line, index) =>
          hang(index === 0 && !labelOnOwnLine ? prefix : indent, indent, line, columns));
        const stacked = labelOnOwnLine ? [...wrap(heading, columns), ...values] : values;
        return stacked.map((line) => clip(line, columns));
      }),
    ]);
  }
  const widths = columnWidths(natural, room);
  const place = (cell: Line, column: number): Line => {
    const spare = widths[column]! - lineWidth(cell);
    const align = node.align?.[column];
    const left = align === "right" ? spare : align === "center" ? Math.floor(spare / 2) : 0;
    const placed = left > 0 ? [span(" ".repeat(left)), ...cell] : cell;
    return column === widths.length - 1 ? placed : pad(placed, widths[column]!);
  };
  return rows.flatMap((row, at) => {
    const cells = widths.map((width, column) => flow(row[column] ?? [], width));
    const height = Math.max(1, ...cells.map((cell) => cell.length));
    const lines = Array.from({ length: height }, (_, index) =>
      cells.flatMap((cell, column) => [...(column > 0 ? [span(GAP)] : []), ...place(cell[index] ?? [], column)]));
    return at === 0 ? [...lines, [span(widths.map((width) => "─".repeat(width)).join(GAP), theme.rule)]] : lines;
  });
}

function blocks(nodes: readonly RootContent[], columns: number, context: Context, tight = false): Line[] {
  const lines: Line[] = [];
  for (const node of nodes) {
    const drawn = block(node, columns, context);
    if (!drawn.length) continue;
    if (lines.length && !tight) lines.push([]);
    for (const line of drawn) lines.push(line);
  }
  return lines;
}

const written = ({ position }: RootContent, columns: number, { text }: Context): Line[] => flow([span(text.slice(position!.start.offset, position!.end.offset))], columns);

function block(node: RootContent, columns: number, context: Context): Line[] {
  const { theme } = context;
  switch (node.type) {
    case "paragraph": return flow(inline(node.children, {}, context), columns);
    case "heading": return flow(inline(node.children, theme.strong, context), columns);
    case "thematicBreak": return [[span("─".repeat(Math.min(columns, 32)), theme.rule)]];
    case "code": return codeBlock(node.value, (node.lang ?? "").toLowerCase(), columns, context);
    case "blockquote":
      if (columns - 2 < MIN_ROOM) return written(node, columns, context);
      return blocks(node.children, columns - 2, context).map((line) => [span("▎ ", theme.rule), ...restyle(line, theme.muted)]);
    case "table": return table(node, columns, context);
    case "html": return node.value.startsWith("<!--") ? [] : plainLines(node.value).flatMap((text) => wrap([span(text, theme.muted)], columns));
    case "list": {
      const first = node.start ?? 1;
      const wide = node.ordered ? String(first + node.children.length - 1).length + 2 : 2;
      if (columns - wide < MIN_ROOM) return written(node, columns, context);
      return node.children.flatMap((item, at) => {
        const mark = item.checked === true ? "☑ " : item.checked === false ? "☐ " : node.ordered ? `${first + at}. `.padStart(wide) : "• ";
        const inset = " ".repeat(textWidth(mark));
        const body = blocks(item.children as RootContent[], columns - inset.length, context, !item.spread);
        const rows = (body.length ? body : [[]]).map((line, index): Line => [span(index === 0 ? mark : inset, index === 0 ? theme.muted : undefined), ...line]);
        return at > 0 && node.spread ? [[], ...rows] : rows;
      });
    }
    case "footnoteDefinition": return hang([span(`[${node.identifier}] `, theme.muted)], [span("  ")], [], columns).concat(blocks(node.children, columns, context));
    default: return [];
  }
}

function definitionsIn(node: Nodes, found = new Map<string, string>()): Map<string, string> {
  if (node.type === "definition") found.set(node.identifier, node.url);
  if ("children" in node) for (const child of node.children) definitionsIn(child, found);
  return found;
}

const DEEP = /^(?:(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])){100}|[ \t>]{200,}[^\s>])/m;
const count = (text: string, mark: RegExp): number => text.match(mark)?.length ?? 0;

/** Lists and quotes a hundred deep, or more marks than anyone writes, in one part or in all: the parser takes minutes for those, and then all of the stack. */
const tangled = (text: string): boolean => DEEP.test(text)
  || count(text, /[*_~[\]|>]|[-+.)][ \t]/g) > 15_000
  || text.split(/\n[ \t]*\n/).some((part) => count(part, /[*_~[\]]/g) > 2_000);

/** A bot's Markdown as lines at most `columns` wide. A text that cannot be drawn is shown as it was written, and takes no conversation down with it. */
export function markdown(source: string, columns: number, theme: Theme): Line[] {
  const text = plainLines(source).join("\n");
  const width = Math.max(1, columns);
  if (!tangled(text)) {
    try {
      const root = fromMarkdown(text, EXTENSIONS);
      return blocks(root.children, width, { theme, definitions: definitionsIn(root), text });
    } catch {}
  }
  return flow([span(text)], width);
}
