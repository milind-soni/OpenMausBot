// With --json, stdout carries exactly one JSON document, errors included ({ ok: false, error, hint, exitCode }); progress
// goes to stderr, dropped by --quiet. Every printed string passes through the transcript's secret redaction. A person's
// terminal gets the same answers drawn; a pipe, a file, CI and a bot's shell get the plain lines, which scripts read.
import { redactSecretsInText } from "../../shared/redact.ts";
import { span, type Line } from "../terminal/style.ts";
import type { Keyboard } from "../terminal/full-screen.ts";
import { drawLines, LiveLines, type Terminal } from "../terminal/terminal.ts";
import { BASE_THEME } from "../terminal/theme.ts";
import type { HeadlessError } from "./args.ts";
import { personsTerminal } from "./bot-shell.ts";
import { decorated, errorLines, type View } from "./view.ts";

export interface HeadlessIo {
  out(text: string): void;
  err(text: string): void;
  readStdin(): Promise<string>;
  /** Set for each of the two that is a person's terminal. */
  screen?: { out?: Terminal | undefined; err?: Terminal | undefined };
  /** Standard input, when a person types into it. */
  keyboard?: Keyboard | undefined;
}

export function processIo(): HeadlessIo {
  return {
    screen: { out: personsTerminal(process.stdout), err: personsTerminal(process.stderr) },
    keyboard: process.stdin.isTTY ? process.stdin : undefined,
    out: (text) => { process.stdout.write(`${text}\n`); },
    err: (text) => { process.stderr.write(`${text}\n`); },
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

/** Commands named in a hint or a warning, as they are typed on this machine: the installer's `openmausbot` command, which
 * runs this one in the server's container, passes its own path in OMB_HOST_COMMAND. */
export function hostCommand(text: string, env: NodeJS.ProcessEnv): string {
  const command = env.OMB_HOST_COMMAND?.trim();
  return command ? text.replace(/(?<![\w./-])openmausbot(?= (?:help|status|models|engine|platform|set-model|bots|channels)\b)/g, () => command) : text;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecretsInText(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry)])) as T;
  }
  return value;
}

export interface Shown {
  result: unknown;
  /** Lines of plain text: the answer without --json, wherever nobody has a terminal to draw on. */
  human: readonly string[];
  /** The same answer drawn; without one, a terminal gets `human` line by line. */
  view?: View;
}

const TURNING = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TURN_MS = 90;

export class Output {
  readonly json: boolean;
  readonly quiet: boolean;
  private readonly io: HeadlessIo;
  private status: { live: LiveLines; words: string; timer: NodeJS.Timeout } | undefined;

  constructor(io: HeadlessIo, mode: { json?: boolean; quiet?: boolean }) {
    this.io = io;
    this.json = mode.json === true;
    this.quiet = mode.quiet === true;
  }

  /** Where work may be drawn while it runs. */
  get live(): Terminal | undefined {
    return this.json || this.quiet ? undefined : this.io.screen?.err;
  }

  /** One JSON line on stderr; on a person's terminal `words` instead, as `working` shows them. */
  progress(event: Record<string, unknown>, words?: string): void {
    if (this.quiet) return;
    if (!this.live) this.io.err(JSON.stringify(redactDeep(event)));
    else if (words) this.working(words);
  }

  /** What is going on, for a person who waits: a line that is gone once the answer comes. Scripts are told nothing. */
  working(words: string): void {
    const terminal = this.live;
    if (!terminal) return;
    const shown = redactSecretsInText(words);
    if (this.status) {
      this.status.words = shown;
      return;
    }
    const live = new LiveLines(terminal);
    const status = { live, words: shown, timer: setInterval(() => draw(), TURN_MS).unref() };
    const draw = () => live.draw([[span(` ${TURNING[Math.floor(Date.now() / TURN_MS) % TURNING.length]} ${status.words}`, BASE_THEME.muted)]]);
    this.status = status;
    draw();
  }

  /** The same line on stderr, staying there on a person's terminal. */
  notice(event: Record<string, unknown>, words: string): void {
    if (this.live) this.say(words);
    else this.progress(event);
  }

  /** Words for the person on stderr, above what comes next; `draw` lays them out for a terminal. */
  say(words: string, draw?: (columns: number) => Line[]): void {
    this.settle();
    const plain = redactSecretsInText(words);
    const columns = this.live?.columns() ?? 0;
    this.io.err(this.live ? drawLines(this.live, draw?.(columns) ?? decorated(plain.split("\n"), columns)) : plain);
  }

  /** Takes the line that says what is going on away; every answer does. */
  settle(): void {
    if (!this.status) return;
    clearInterval(this.status.timer);
    this.status.live.clear();
    this.status = undefined;
  }

  async result({ result, human, view }: Shown): Promise<void> {
    this.settle();
    const terminal = this.io.screen?.out;
    if (this.json) this.io.out(JSON.stringify(redactDeep(result), null, 2));
    else if (!terminal) for (const line of human) this.io.out(redactSecretsInText(line));
    else this.io.out(drawLines(terminal, view ? await view.draw(redactDeep(await view.of()), terminal) : decorated(human.map((line) => redactSecretsInText(line)), terminal.columns())));
  }

  error(error: HeadlessError, env: NodeJS.ProcessEnv = {}): void {
    this.settle();
    const hint = error.hint && hostCommand(error.hint, env);
    const body = { ok: false, error: error.message, ...(hint ? { hint } : {}), exitCode: error.exitCode };
    const terminal = this.io.screen?.err;
    if (this.json) this.io.out(JSON.stringify(redactDeep(body), null, 2));
    else if (terminal) this.io.err(drawLines(terminal, errorLines({ message: redactSecretsInText(error.message), hint: hint && redactSecretsInText(hint), exitCode: error.exitCode }, terminal.columns())));
    else {
      this.io.err(redactSecretsInText(`error: ${error.message}`));
      if (hint) this.io.err(redactSecretsInText(`hint: ${hint}`));
    }
  }
}

export const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 8)}…` : id);

export const oneLine = (text: string, max = 120): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
