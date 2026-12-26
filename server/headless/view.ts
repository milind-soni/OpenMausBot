import { clip, hang, lineWidth, pad, span, type Line, type Style } from "../terminal/style.ts";
import type { Terminal } from "../terminal/terminal.ts";
import { BASE_THEME as THEME } from "../terminal/theme.ts";
import { COMMAND_NAMES, EXIT, HEADLESS_VERBS } from "./args.ts";

/** An answer drawn for a person at a terminal. `of` is all that `draw` reads, so what must not be shown is taken out of
 * it before any of it is laid out. */
export interface View {
  of(): unknown;
  draw(of: any, terminal: Terminal): Line[] | Promise<Line[]>;
}

/** `of` as a function reads more than the plain answer needs, only when it is drawn. */
export const view = <T>(of: T | (() => Promise<T>), draw: (of: T, terminal: Terminal) => Line[] | Promise<Line[]>): View =>
  ({ of: typeof of === "function" ? of as () => Promise<T> : () => of, draw });

/** Prose any wider than this is hard to follow from one line to the next. */
export const READABLE = 100;

/** Enough of an id to type back. */
export const startOfId = (id: string): string => (/^[0-9a-f]{8}-/i.test(id) ? id.slice(0, 8) : id);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const two = (value: number) => String(value).padStart(2, "0");

/** 12s, 4m, 1h 05m, 3d. `fine` keeps the seconds of the first hour, for a clock that runs. */
export function elapsed(ms: number, fine = false): string {
  const spent = Math.max(0, ms);
  const minutes = Math.floor(spent / MINUTE);
  if (spent < MINUTE) return `${Math.floor(spent / SECOND)}s`;
  if (spent < HOUR) return fine ? `${minutes}m ${two(Math.floor(spent / SECOND) % 60)}s` : `${minutes}m`;
  if (spent < DAY) return `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
  return `${Math.floor(spent / DAY)}d`;
}

export function onDay(at: number, now = Date.now()): string {
  const [then, today] = [new Date(at), new Date(now)];
  return then.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(then.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

/** "Today", "Yesterday", or the day itself. */
export function dayName(at: number, now = Date.now()): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (at >= midnight) return "Today";
  return at >= new Date(midnight - 1).setHours(0, 0, 0, 0) ? "Yesterday" : onDay(at, now);
}

export function ago(at: number | null | undefined, now = Date.now()): string {
  if (!at) return "";
  const spent = now - at;
  if (spent < MINUTE) return "just now";
  if (spent < HOUR) return `${Math.floor(spent / MINUTE)}m ago`;
  if (spent < DAY) return `${Math.floor(spent / HOUR)}h ago`;
  return spent < 7 * DAY ? `${Math.floor(spent / DAY)}d ago` : onDay(at, now);
}

export interface Column {
  /** Gives way when the window is too narrow for every column. */
  flex?: boolean;
  right?: boolean;
}

const GAP = 2;
const LEAST = 8;

/** Lays rows out in the same columns, wherever each is drawn. A column no row fills takes no room. */
export function columnsFor(rows: readonly (readonly Line[])[], width: number, spec: readonly Column[]): (row: readonly Line[]) => Line {
  const wide = spec.map((_, at) => rows.reduce((most, row) => Math.max(most, lineWidth(row[at] ?? [])), 0));
  const used = spec.map((_, at) => at).filter((at) => wide[at]! > 0);
  let over = used.reduce((sum, at) => sum + wide[at]!, 0) + GAP * Math.max(0, used.length - 1) - width;
  while (over > 0) {
    const widest = used.filter((at) => spec[at]!.flex && wide[at]! > LEAST).sort((a, b) => wide[b]! - wide[a]!)[0];
    if (widest === undefined) break;
    wide[widest]! -= 1;
    over -= 1;
  }
  return (row) => {
    const line: Line = [];
    used.forEach((at, index) => {
      const cell = clip([...(row[at] ?? [])], wide[at]!);
      if (index > 0) line.push(span(" ".repeat(GAP)));
      if (spec[at]!.right) line.push(span(" ".repeat(wide[at]! - lineWidth(cell))), ...cell);
      else line.push(...(index === used.length - 1 ? cell : pad(cell, wide[at]!)));
    });
    return clip(line, width);
  };
}

const PROGRAMS = ["serve", "start", "setup", "pair", "devices", "service install", "browser install", "account login", "account logout", "account status"];
const NAMES = [...COMMAND_NAMES, ...PROGRAMS].sort((a, b) => b.length - a.length).join("|");
const VALUE = String.raw`(?:"[^"]*"|[^\s,;)"\x60]*[^\s,;.)"\x60])`;
const COMMAND = new RegExp(String.raw`(\x60?)((?:npx )?openmausbot(?: help(?![\w-]))?(?: (?:${NAMES}|all)(?![\w-]))?(?: (?:--?[a-z][\w-]*(?:[ =](?!-)${VALUE})?|[A-Z][A-Z_]*\u2026?|"[^"]*"))*)\1`, "g");

/** A sentence, with the commands it names set apart so they are easy to find and copy. */
export function prose(text: string, style?: Style): Line {
  const line: Line = [];
  let from = 0;
  for (const match of text.matchAll(COMMAND)) {
    if (match.index > from) line.push(span(text.slice(from, match.index), style));
    line.push(span(match[2]!, { ...style, ...THEME.accent }));
    from = match.index + match[0].length;
  }
  if (from < text.length) line.push(span(text.slice(from), style));
  return line;
}

const MARKS: ReadonlyArray<[RegExp, string, Style, Style?]> = [
  [/^✓ /, "✓", THEME.good],
  [/^✗ /, "✗", THEME.bad],
  [/^(?:error|problem): /, "✗", THEME.bad],
  [/^warning: /, "!", THEME.warn],
  [/^hint: /, " ", {}, THEME.muted],
];

const hung = (lead: Line, words: Line, columns: number): Line[] => (words.length ? hang(lead, [span(" ".repeat(lineWidth(lead)))], words, columns) : [[]]);

/** A sentence behind its mark, the rows after the first under its words. */
export const marked = (sign: string, style: Style, text: string, columns: number, words?: Style): Line[] =>
  hung([span(" "), span(sign, style), span(" ")], prose(text, words), columns);

/** Plain lines for a person's terminal: marks in colour, commands set apart, long lines hung under their start. */
export function decorated(lines: readonly string[], columns: number): Line[] {
  return lines.flatMap((text) => {
    const indent = /^ */.exec(text)![0];
    const body = text.slice(indent.length);
    const mark = MARKS.find(([pattern]) => pattern.test(body));
    const lead = mark ? [span(` ${indent}`), span(mark[1], mark[2]), span(" ")] : [span(` ${indent}`)];
    return hung(lead, prose(mark ? body.replace(mark[0], "") : body, mark?.[3]), columns);
  });
}

/** What a command changed, then what there is to know or do next. */
export const changed = (done: string, next: readonly string[] = []): View => view({ done, next }, (of, terminal) => [
  ...marked("✓", THEME.good, of.done, terminal.columns()), ...of.next.flatMap((line) => marked(" ", {}, line, terminal.columns(), THEME.muted)),
]);

/** A line of its own, and a sentence after a question, start with a capital, unless the first word is a command. */
const opened = (text: string): string => text.replace(/(^|\? )([a-z]+)(?= )/g, (whole, before: string, word: string, at: number) =>
  word === "openmausbot" || (HEADLESS_VERBS.has(word) && !/^run `?openmausbot/.test(text.slice(at + before.length))) ? whole : `${before}${word[0]!.toUpperCase()}${word.slice(1)}`);

export interface Refusal { message: string; hint?: string | undefined; exitCode: number }

export const errorLines = ({ message, hint, exitCode }: Refusal, columns: number): Line[] => [
  ...(exitCode === EXIT.interrupted ? marked("·", THEME.muted, opened(message), columns) : marked("✗", THEME.bad, opened(message), columns)),
  ...(hint ? marked(" ", {}, opened(hint), columns, THEME.muted) : []),
];
