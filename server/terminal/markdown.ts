import type { Nodes, PhrasingContent, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { highlight } from "./highlight.ts";
import { clip, hang, lineText, lineWidth, pad, restyle, span, wrap, type Line, type Style } from "./style.ts";
import { plainLines, textWidth } from "./text.ts";
import type { Theme } from "./theme.ts";

const EXTENSIONS = { extensions: [gfm({ singleTilde: false })], mdastExtensions: [gfmFromMarkdown()] };
const MIN_COLUMN = 6;
const GAP = "  ";
/** Characters of an address beside the words of a link. */
const ADDRESS = 48;

interface Context { theme: Theme; definitions: Map<string, string> }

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
    return body.flatMap((row, at) => [
      ...(at > 0 ? [[]] : []),
      ...row.flatMap((cell, column) => hang([...(head[column] ?? []), span(": ", theme.muted)], [span("  ")], split(cell)[0] ?? [], columns)),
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
    lines.push(...drawn);
  }
  return lines;
}

function block(node: RootContent, columns: number, context: Context): Line[] {
  const { theme } = context;
  switch (node.type) {
    case "paragraph": return flow(inline(node.children, {}, context), columns);
    case "heading": return flow(inline(node.children, theme.strong, context), columns);
    case "thematicBreak": return [[span("─".repeat(Math.min(columns, 32)), theme.rule)]];
    case "code": return codeBlock(node.value, (node.lang ?? "").toLowerCase(), columns, context);
    case "blockquote": return blocks(node.children, Math.max(1, columns - 2), context).map((line) => [span("▎ ", theme.rule), ...restyle(line, theme.muted)]);
    case "table": return table(node, columns, context);
    case "html": return node.value.startsWith("<!--") ? [] : plainLines(node.value).flatMap((text) => wrap([span(text, theme.muted)], columns));
    case "list": {
      const first = node.start ?? 1;
      const wide = node.ordered ? String(first + node.children.length - 1).length + 2 : 2;
      return node.children.flatMap((item, at) => {
        const mark = item.checked === true ? "☑ " : item.checked === false ? "☐ " : node.ordered ? `${first + at}. `.padStart(wide) : "• ";
        const inset = " ".repeat(textWidth(mark));
        const body = blocks(item.children as RootContent[], Math.max(1, columns - inset.length), context, !item.spread);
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

/** A bot's Markdown as lines at most `columns` wide. */
export function markdown(source: string, columns: number, theme: Theme): Line[] {
  const root = fromMarkdown(plainLines(source).join("\n"), EXTENSIONS);
  return blocks(root.children, Math.max(1, columns), { theme, definitions: definitionsIn(root) });
}
