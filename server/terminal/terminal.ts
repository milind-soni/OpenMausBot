import type { WriteStream } from "node:tty";

import { clip, encode, lineWidth, type Depth, type Line } from "./style.ts";

/** A person's terminal, for output drawn for them. A pipe, CI and TERM=dumb have none and get the plain text. */
export interface Terminal {
  depth: Depth;
  columns(): number;
  rows(): number;
  write(text: string): void;
  onResize?(listener: () => void): void;
  offResize?(listener: () => void): void;
}

type Stream = Pick<WriteStream, "columns" | "rows" | "write"> & Partial<Pick<WriteStream, "isTTY" | "getColorDepth" | "on" | "off">>;

export function terminalOn(stream: Stream, env: NodeJS.ProcessEnv = process.env): Terminal | undefined {
  if (!stream.isTTY || !stream.getColorDepth || env.TERM === "dumb" || env.CI) return undefined;
  return {
    depth: stream.getColorDepth(env as Record<string, string>) as Depth,
    columns: () => Math.max(20, stream.columns || 80),
    rows: () => Math.max(6, stream.rows || 24),
    write: (text) => { stream.write(text); },
    onResize: (listener) => { stream.on?.("resize", listener); },
    offResize: (listener) => { stream.off?.("resize", listener); },
  };
}

const TURNING = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const TURN_MS = 90;
/** The sign in front of words that wait for something; it turns every `TURN_MS`. */
export const turning = (now = Date.now()): string => TURNING[Math.floor(now / TURN_MS) % TURNING.length]!;

export const drawLines = (terminal: Terminal, lines: readonly Line[]): string => lines.map((line) => encode(line, terminal.depth)).join("\n");

const HIDE = "\u001b[?25l";
const SHOW = "\u001b[?25h";
// Terminals that know mode 2026 paint what lies between the two in one go; the others ignore it.
const BEGIN = "\u001b[?2026h";
const END = "\u001b[?2026l";

/** What ends or stops a program with no "exit" to give the cursor back in. Windows sends only the first, and can raise none of the others. */
const SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGTSTP"];

/** Lines at the end of the output that change in place while work runs, and are gone once it ends. */
export class LiveLines {
  private readonly terminal: Terminal;
  private widths: number[] = [];
  private heard: readonly NodeJS.Signals[] = [];
  private readonly restore = () => { this.terminal.write(SHOW); };
  private readonly onSignal = (signal: NodeJS.Signals): void => {
    this.clear();
    if (!process.listenerCount(signal)) process.kill(process.pid, signal);
  };

  constructor(terminal: Terminal) {
    this.terminal = terminal;
  }

  /** Back to the first line; a narrower window has wrapped the ones already drawn. */
  private home(): string {
    const columns = this.terminal.columns();
    const rows = this.widths.reduce((sum, width) => sum + Math.max(1, Math.ceil(width / columns)), 0);
    return rows > 1 ? `\r\u001b[${rows - 1}A` : "\r";
  }

  draw(lines: readonly Line[]): void {
    const columns = this.terminal.columns();
    const shown = lines.slice(0, this.terminal.rows() - 1).map((line) => clip(line, columns));
    const first = this.widths.length === 0;
    if (first) {
      process.once("exit", this.restore);
      // Whoever listens already goes on after the signal, and clears these lines when it is done.
      this.heard = SIGNALS.filter((signal) => !process.listenerCount(signal));
      for (const signal of this.heard) process.on(signal, this.onSignal);
    }
    // After a glyph in the last column the cursor still stands on it, and clearing to the end would take it away.
    const body = shown.map((line) => encode(line, this.terminal.depth) + (lineWidth(line) < columns ? "\u001b[K" : "")).join("\n");
    this.terminal.write(`${BEGIN}${first ? HIDE : this.home()}${body}${lineWidth(shown.at(-1) ?? []) < columns ? "\u001b[J" : ""}${END}`);
    this.widths = shown.map(lineWidth);
  }

  /** Lines that stay, printed where the changing ones were; the next draw goes below them. */
  above(lines: readonly Line[]): void {
    this.clear();
    if (lines.length) this.terminal.write(`${drawLines(this.terminal, lines)}\n`);
  }

  clear(): void {
    if (!this.widths.length) return;
    this.terminal.write(`${BEGIN}${this.home()}\u001b[J${SHOW}${END}`);
    this.widths = [];
    process.removeListener("exit", this.restore);
    for (const signal of this.heard) process.removeListener(signal, this.onSignal);
  }
}
