import { KeyReader, type Input } from "./keys.ts";
import { Painter, type Frame } from "./paint.ts";
import type { Terminal } from "./terminal.ts";
import { oneLineOf } from "./text.ts";
import { BASE_THEME, luminance, themeOn, type Theme } from "./theme.ts";

/** Standard input, as far as the full screen needs it. */
export interface Keyboard {
  setRawMode?(on: boolean): unknown;
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data" | "end" | "error", listener: (data?: any) => void): unknown;
  off(event: "data" | "end" | "error", listener: (data?: any) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** In the order they are switched on; they go off the other way round. */
const MODES: ReadonlyArray<[on: string, off: string]> = [
  ["\u001b[22;0t", "\u001b[23;0t"], // the window's title, kept and put back
  ["\u001b[?1049h", "\u001b[?1049l"], // the alternate screen
  ["\u001b[?7l", "\u001b[?7h"], // a long row is cut, not wrapped
  ["\u001b[?2004h", "\u001b[?2004l"], // a paste is told apart from typing
  ["\u001b[?1004h", "\u001b[?1004l"], // the window says when the person leaves it
  ["\u001b[?1007s\u001b[?1007h", "\u001b[?1007r"], // the wheel sends arrow keys
  ["\u001b[>5u", "\u001b[<u"], // Shift-Enter and Escape are keys of their own (kitty)
  ["\u001b[>4;2m", "\u001b[>4m"], // the same in xterm
];
const ENTER = MODES.map(([on]) => on).join("");
// Some terminals take the last of these for an underline, so the plain style comes after them all.
const LEAVE = `${[...MODES].reverse().map(([, off]) => off).join("")}\u001b[0m\u001b[?25h`;
/** Its ink and ground, then its name: every terminal answers the last, so the others are not waited for in vain. */
const ASK = "\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[c";

const ESCAPE_MS = 40;
const LOST_PASTE_MS = 1_000;
const ANSWER_MS = 250;
const STOP_MS = 100;
const ENDS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

export interface FullScreenEvents {
  input(input: Input): void;
  invalidate(): void;
  painted(frame: Frame, columns: number, rows: number): void;
  /** Draw everything again: the window changed size, or the person came back to it. */
  redraw(): void;
  /** The terminal is gone. */
  gone(): void;
}

/** Holds the whole terminal until `close`, which every way out goes through. */
export class FullScreen {
  theme: Theme = BASE_THEME;
  private readonly terminal: Terminal;
  private readonly keyboard: Keyboard;
  private readonly events: FullScreenEvents;
  private readonly painter = new Painter();
  private readonly reader = new KeyReader();
  private readonly colours: { ink?: number; ground?: number } = {};
  private isOpen = false;
  private titled: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private answered: () => void = () => undefined;
  /** The terminal has said what it is asked at the start, or will not. */
  readonly ready: Promise<void>;

  constructor(terminal: Terminal, keyboard: Keyboard, events: FullScreenEvents) {
    this.terminal = terminal;
    this.keyboard = keyboard;
    this.events = events;
    this.ready = new Promise((resolve) => { this.answered = resolve; });
  }

  open(): void {
    this.keyboard.setEncoding("utf8");
    this.keyboard.on("data", this.onData);
    this.keyboard.on("end", this.onGone);
    this.keyboard.on("error", this.onGone);
    this.terminal.onResize?.(this.onResize);
    process.on("exit", this.close);
    process.on("uncaughtExceptionMonitor", this.close);
    for (const signal of ENDS) process.on(signal, this.onEnd);
    this.enter();
    this.terminal.write(ASK);
    setTimeout(this.answered, ANSWER_MS).unref();
  }

  private enter(): void {
    this.events.invalidate();
    this.isOpen = true;
    this.keyboard.setRawMode?.(true);
    this.keyboard.resume();
    this.painter.forget();
    this.titled = undefined;
    this.terminal.write(ENTER);
  }

  private leave(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.events.invalidate();
    clearTimeout(this.timer);
    this.terminal.write(LEAVE);
    try {
      this.keyboard.setRawMode?.(false);
    } catch {
      // The terminal is gone, and its mode with it.
    }
    this.keyboard.pause();
  }

  /** Gives the terminal back as it was. More than once does no harm. */
  readonly close = (): void => {
    this.leave();
    clearTimeout(this.timer);
    this.keyboard.off("data", this.onData);
    this.keyboard.off("end", this.onGone);
    this.keyboard.off("error", this.onGone);
    this.terminal.offResize?.(this.onResize);
    process.off("exit", this.close);
    process.off("uncaughtExceptionMonitor", this.close);
    process.off("SIGCONT", this.onContinue);
    for (const signal of ENDS) process.off(signal, this.onEnd);
  };

  /** Ctrl-Z as other programs take it: the shell has the terminal until `fg`. */
  suspend(): void {
    if (process.platform === "win32") return;
    this.leave();
    process.once("SIGCONT", this.onContinue);
    // The whole job stops, with the npx or shell script that may have started this.
    process.kill(0, "SIGTSTP");
    // Still running: this is all its window runs, with no shell to go back to.
    this.timer = setTimeout(this.onContinue, STOP_MS);
  }

  /** Something else wrote on the screen. */
  repaint(): void {
    this.events.invalidate();
    this.painter.forget();
    this.events.redraw();
  }

  draw(frame: Frame): void {
    if (!this.isOpen) return;
    const columns = this.terminal.columns();
    const rows = this.terminal.rows();
    const bytes = this.painter.paint(frame, columns, rows, this.terminal.depth);
    try {
      if (bytes) this.terminal.write(bytes);
    } catch (error) {
      this.painter.forget();
      this.events.invalidate();
      throw error;
    }
    this.events.painted(frame, columns, rows);
  }

  title(words: string): void {
    const titled = oneLineOf(words);
    if (!this.isOpen || titled === this.titled) return;
    this.titled = titled;
    this.terminal.write(`\u001b]2;${titled}\u001b\\`);
  }

  private readonly onData = (bytes: string): void => {
    if (!this.isOpen) return;
    clearTimeout(this.timer);
    for (const input of this.reader.feed(bytes)) this.take(input);
    if (this.reader.waiting) this.timer = setTimeout(() => { for (const input of this.reader.settle()) this.take(input); }, this.reader.waiting === "paste" ? LOST_PASTE_MS : ESCAPE_MS);
  };

  private take(input: Input): void {
    if (!this.isOpen) return;
    if (input.kind === "colour") {
      this.colours[input.of] = input.rgb;
      return;
    }
    if (input.kind !== "identified") {
      this.events.input(input);
      return;
    }
    const { ink, ground } = this.colours;
    // Shades of the ground need more than the sixteen colours.
    if (ground !== undefined && this.terminal.depth >= 8) this.theme = themeOn(ground, ink ?? (luminance(ground) > 0.4 ? 0x1f1f1f : 0xe4e4e4));
    this.answered();
    this.repaint();
  }

  private readonly onResize = (): void => { this.repaint(); };
  private readonly onGone = (): void => { this.events.gone(); };
  private readonly onContinue = (): void => {
    process.off("SIGCONT", this.onContinue);
    clearTimeout(this.timer);
    this.enter();
    this.events.redraw();
  };
  private readonly onEnd = (signal: NodeJS.Signals): void => {
    this.close();
    process.kill(process.pid, signal);
  };
}
