import { cliCommand, cliPrefix } from "../cli-invocation.ts";
import { usage, USAGE } from "../cli-usage.ts";
import { hang, lineWidth, span, type Line } from "../terminal/style.ts";
import { drawLines } from "../terminal/terminal.ts";
import { textWidth } from "../terminal/text.ts";
import { BASE_THEME as THEME } from "../terminal/theme.ts";
import { COMMAND_NAMES, EXIT, usageError } from "./args.ts";
import { personsTerminal } from "./bot-shell.ts";
import { closest, didYouMean } from "./closest.ts";
import { ABOUT, SERVER_COMMANDS, TOP_LEVEL } from "./command-names.ts";
import { columnsFor, decorated, errorLines, prose, READABLE, view } from "./view.ts";

const GROUPS: ReadonlyArray<readonly [title: string, commands: readonly string[]]> = [
  ["Work", ["chat", 'run BOT "do this"', 'send BOT "text"', "wait BOT", "messages BOT", "stop BOT"]],
  ["Workspace", ["status --watch", "bots", "channels", "threads list BOT", "models", "doctor"]],
  ["Make", ["new-bot NAME", "new-channel NAME --members A,B", "set-model BOT --model M", "engine set KIND --key-env VAR", "team apply FILE"]],
  ["Servers", ["login", "servers", "start", "serve", "pair", "service install"]],
];

const about = (command: string): string => ABOUT[command.split(" ").slice(0, 2).join(" ")] ?? ABOUT[command.split(" ")[0]!] ?? "";

/** A command as it is typed: its name in colour, what goes after it quieter. */
function written(command: string): Line {
  const name = COMMAND_NAMES.concat(Object.keys(SERVER_COMMANDS)).filter((known) => `${command} `.startsWith(`${known} `)).sort((a, b) => b.length - a.length)[0] ?? command;
  return [span(name, THEME.accent), ...(command.length > name.length ? [span(command.slice(name.length), THEME.muted)] : [])];
}

/** One screen: the commands people start with. */
export function shortHelp(prefix: string, columns: number): Line[] {
  const rows = GROUPS.map(([title, commands]) => ({ title, rows: commands.map((command): Line[] => [written(command), [span(about(command))]]) }));
  const layout = columnsFor(rows.flatMap((group) => group.rows), columns - 3, [{ flex: true }, { flex: true }]);
  return [
    [span(` ${prefix}`, THEME.strong), span(" COMMAND", THEME.muted)],
    ...rows.flatMap((group): Line[] => [[], [span(` ${group.title}`, THEME.strong)], ...group.rows.map((row): Line => [span("  "), ...layout(row)])]),
    [], ...decorated([`${prefix} help COMMAND explains one. ${prefix} help all lists everything.`], columns),
  ];
}

const capital = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

const FROM_WAYS_IN = "Ways in (pick one";
const WITH_WAYS_IN = new Set(["serve", "start", "setup", "service"]);

/** What the usage text says about one of the server's own commands: how it is written, then what it does. */
export function serverCommandHelp(command: string): string | undefined {
  if (!Object.hasOwn(SERVER_COMMANDS, command)) return undefined;
  const lines = USAGE.split("\n");
  const block = (from: number, goesOn: RegExp) => {
    let end = from + 1;
    while (goesOn.test(lines[end] ?? "")) end++;
    return from < 0 ? [] : lines.slice(from, end);
  };
  const usageLines = block(lines.findIndex((line) => line.startsWith(`  openmausbot ${command} `)), /^ {10,}/).map((line) => line.slice(2));
  const said = block(lines.findIndex((line) => line.startsWith(`${command} `)), /^ {8}/).map((line, at) => `  ${at === 0 ? capital(line.slice(command.length).trim()) : line.trim()}`);
  const waysIn = lines.findIndex((line) => line.startsWith(FROM_WAYS_IN));
  const options = WITH_WAYS_IN.has(command) ? ["", ...lines.slice(waysIn, lines.findIndex((line, at) => at > waysIn && line.startsWith("Drive a running workspace")) - 1)] : [];
  return [...usageLines, ...said, ...options].join("\n");
}

const OPTION = /(--?[a-z][\w-]*)/g;
const withOptions = (line: Line): Line => line.flatMap((part) => (part.style ? [part]
  : part.text.split(OPTION).filter(Boolean).map((text) => (/^--?[a-z]/.test(text) ? span(text, THEME.accent) : span(text)))));

interface Block { kind: "written" | "option" | "said"; text: string }

/** A help text in its parts: a way to write the command, an option with what it does, or a sentence. */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  for (const line of text.split("\n")) {
    const last = blocks.at(-1);
    const kind = /^openmausbot\b/.test(line) ? "written" as const : /^--[a-z]/.test(line) ? "option" as const : "said" as const;
    const goesOn = kind === "said" && last !== undefined && (last.kind === "said" ? Boolean(line.trim() && last.text) && !/[.:]$/.test(last.text) : /^ {10,}/.test(line));
    if (goesOn) last.text += ` ${line.trim()}`;
    else blocks.push({ kind, text: line.trim() });
  }
  return blocks;
}

const PART = /\[(?:[^[\]]|\[[^\]]*\])*\]\S*|\([^)]*\)\S*|"[^"]*"|\S+/g;
const INDENT = 5;

/** A way to write a command, broken only between its parts. */
function writtenLines(usageText: string, columns: number): Line[] {
  const lead: Line = [span(" openmausbot ", THEME.strong)];
  const rows: string[] = [];
  for (const part of usageText.match(PART) ?? []) {
    const row = rows.at(-1);
    const room = columns - (rows.length > 1 ? INDENT : lineWidth(lead));
    if (row !== undefined && textWidth(row) + 1 + textWidth(part) <= room) rows[rows.length - 1] = `${row} ${part}`;
    else rows.push(part);
  }
  const under: Line = [span(" ".repeat(INDENT))];
  return rows.length ? rows.flatMap((row, at) => hang(at === 0 ? lead : under, under, at === 0 ? written(row) : [span(row, THEME.muted)], columns)) : [lead];
}

/** A command's help for a person's terminal. */
export function helpLines(text: string, terminalColumns: number): Line[] {
  const columns = Math.min(READABLE + 10, terminalColumns);
  let before: Block["kind"] | undefined;
  return blocksOf(text).flatMap(({ kind, text: words }): Line[] => {
    const apart: Line[] = before && kind !== before ? [[]] : [];
    before = words ? kind : undefined;
    if (!words) return [[]];
    if (kind === "option") {
      const [, option, about] = /^(--[a-z-]+) +(.*)$/.exec(words) ?? [];
      return [...apart, ...hang([span(` ${(option ?? words).padEnd(13)}`, THEME.accent)], [span(" ".repeat(14))], withOptions(prose(capital(about ?? ""))), columns)];
    }
    if (kind === "said") return [...apart, ...hang([span(" ")], [span(" ")], withOptions(prose(words)), columns)];
    const [usageText, note] = words.replace(/^openmausbot ?/, "").split(/ {2,}/, 2) as [string, string?];
    return [...apart, ...writtenLines(usageText, columns), ...(note ? hang([span(" ".repeat(INDENT))], [span(" ".repeat(INDENT))], [span(capital(note))], columns) : [])];
  });
}

export const flagsOf = (command: string): string[] => [...(serverCommandHelp(command) ?? "").matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1]!);

/** What the command line answers to a command or an option it does not know. */
export function refuse(error: string, argv: readonly string[]): number {
  const typed = argv[0] ?? "";
  const unknownOption = /^unknown argument "--([^"]+)"$/.exec(error)?.[1];
  const meant = error.startsWith("unknown command") ? closest(typed, TOP_LEVEL).map((name) => cliCommand(name))
    : unknownOption ? closest(unknownOption, flagsOf(typed)).map((name) => `--${name}`) : [];
  const terminal = personsTerminal(process.stderr);
  const guess = meant.length ? `Did you mean ${meant.join(" or ")}?` : "";
  console.error(terminal
    ? drawLines(terminal, errorLines({ message: error, hint: `${guess ? `${guess} ` : ""}${cliCommand("help")} lists the commands`, exitCode: EXIT.usage }, terminal.columns()))
    : [error, ...(guess ? [guess] : []), `All commands and options: ${cliCommand("--help")}`].join("\n"));
  return EXIT.usage;
}

/** `openmausbot --help`: the whole text for a pipe; one screen, or the one command asked about, for a person. */
export function showUsage(argv: readonly string[]): number {
  const terminal = personsTerminal(process.stdout);
  if (!terminal) {
    console.log(usage(cliPrefix()));
    return EXIT.done;
  }
  // `login`, `logout` and `status` come here only as `account`'s own.
  const topic = ["login", "logout", "status"].includes(argv[0] ?? "") ? "account" : argv[0] === "sessions" ? "devices" : argv[0] ?? "";
  const one = serverCommandHelp(topic);
  console.log(drawLines(terminal, one ? helpLines(one, terminal.columns()) : shortHelp(cliPrefix(), terminal.columns())));
  return EXIT.done;
}

/** `help all`, or what the usage text says about one of the server's own commands. */
export function helpOn(topic: string): string {
  const text = topic === "all" ? usage(cliPrefix()) : serverCommandHelp(topic);
  if (text === undefined) throw usageError(`no command "${topic}"`, didYouMean(topic, TOP_LEVEL, "openmausbot help lists the commands", (name) => `openmausbot help ${name}`));
  return text;
}

/** The whole text keeps the layout it has; one command's is laid out for the window. */
export const helpView = (text: string) => view(text, (of, terminal) => (of.startsWith("openmausbot — ") ? decorated(of.split("\n"), terminal.columns()) : helpLines(of, terminal.columns())));
