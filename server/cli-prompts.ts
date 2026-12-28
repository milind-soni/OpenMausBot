import { confirm as clackConfirm, isCancel, password, S_BAR, S_BAR_END, S_BAR_START, S_WARN, select, text } from "@clack/prompts";
import { createInterface } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { stripVTControlCharacters, styleText } from "node:util";

import { span, type Depth, type Line, type Style } from "./terminal/style.ts";
import { drawLines, LiveLines, TURN_MS, turning, type Terminal } from "./terminal/terminal.ts";
import { wordRows } from "./terminal/text.ts";
import { BASE_THEME as THEME } from "./terminal/theme.ts";

export interface SetupIo {
  /** Everything up to `close` stands along one line down the screen. */
  open(title: string): void;
  close(words: string): void;
  log(line: string, kind?: "problem"): void;
  /** Shows the words while the task runs. */
  working<T>(words: string, task: () => Promise<T>): Promise<T>;
  /** Leaves the terminal to another program while the task runs. */
  outside<T>(task: () => Promise<T>): Promise<T>;
  ask(question: string): Promise<string>;
  secret(question: string): Promise<string>;
  choose(question: string, options: readonly string[], defaultIndex?: number): Promise<number>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
}

export class SetupCancelled extends Error {
  constructor() {
    super("Setup cancelled.");
    this.name = "SetupCancelled";
  }
}

type TerminalInput = Readable & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};
type TerminalOutput = Writable & { isTTY?: boolean; columns?: number; rows?: number; getColorDepth?(): number };
type PromptContext = { input: TerminalInput; output: TerminalOutput; signal: AbortSignal };

function displayText(value: string, multiline = false): string {
  // stripVTControlCharacters misses OSC 8 hyperlinks whose URI carries RFC 3986 characters like ( ) +, leaving the URI and
  // BEL as text (nodejs/node#64313), so whole OSC sequences (ESC ] or the lone C1 byte) are stripped first.
  // eslint-disable-next-line no-control-regex
  const withoutOsc = value.replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g, "");
  const plain = stripVTControlCharacters(withoutOsc);
  // Provider labels must not issue terminal control commands. stripVTControlCharacters treats a trailing BEL differently
  // across Node versions, so glyph-less controls are removed outright (padding them would counterfeit whitespace).
  // eslint-disable-next-line no-control-regex
  const withoutControls = plain.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => {
    if (character === "\n") return multiline ? "\n" : " ";
    if (character === "\t" || character === "\r") return " ";
    return "";
  });
  // Log lines must not end in trailing spaces; question prompts keep spacing like "Key: ".
  return multiline ? withoutControls.replace(/[ \t]+(?=\n|$)/g, "") : withoutControls;
}

/** Up to the corner of a prompt that was cut off, emptied: Clack ends its frame, and then itself, with a new row. */
const CORNER = "\u001b[2A\u001b[2K";

/** The end of a question that only a prompt without a box needs. */
const bare = (question: string): string => displayText(question).replace(/(?: \(hidden\))?:\s*$/, "");

/** What a choice is called, with the words after its dash set back. */
function choiceLabel(label: string): string {
  const [name, ...note] = displayText(label).split(" \u2014 ");
  return note.length ? `${name}${styleText("dim", ` \u2014 ${note.join(" \u2014 ")}`)}` : name!;
}

/** Readline has no output stream for secrets, so even pasted input is never echoed. */
function plainText(question: string, hidden: boolean, context: PromptContext): Promise<string> {
  const { input, output, signal } = context;
  return new Promise((resolve, reject) => {
    input.setRawMode?.(hidden);
    const rl = createInterface({ input, terminal: hidden });
    let finished = false;
    const finish = (answer?: string, error?: unknown) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      rl.close();
      output.write("\n");
      if (error) reject(error);
      else resolve(answer ?? "");
    };
    const cancel = () => finish(undefined, signal.reason ?? new SetupCancelled());
    signal.addEventListener("abort", cancel, { once: true });
    rl.once("line", (answer) => finish(answer));
    rl.once("close", () => finish(undefined, new SetupCancelled()));
    output.write(question);
  });
}

export function defaultSetupIo(input: TerminalInput = process.stdin, output: TerminalOutput = process.stdout): SetupIo {
  const rich = () => output.isTTY === true && process.env.TERM !== "dumb" && process.env.NO_COLOR === undefined
    && (output.columns ?? 80) >= 30 && (output.rows ?? 24) >= 8;
  const screen: Terminal = {
    get depth() { return (output.getColorDepth?.() ?? 4) as Depth; },
    columns: () => output.columns ?? 80, rows: () => output.rows ?? 24, write: (bytes) => { output.write(bytes); },
  };
  let framed = false;
  /** A question was last: a row of air keeps its answer apart from what is said next. */
  let answered = false;
  /** The last row of a cancelled Clack prompt: its corner when it was cut off, else a row of air. */
  let left: "corner" | "air" | undefined;
  const beside = (sign: string, words = "", style?: Style): Line => [span(sign, style ?? THEME.rule), ...(words ? [span(`  ${words}`)] : [])];
  const draw = (lines: readonly Line[]) => { output.write(`${drawLines(screen, lines)}\n`); };
  const drawn = () => framed && rich();
  const along = (words: string, first: Line[], sign: string, style?: Style): Line[] =>
    [...first, ...displayText(words, true).split("\n").flatMap((row) => wordRows(row, screen.columns() - 4)).map((row, at) => (at === 0 ? beside(sign, row, style) : beside(S_BAR, row)))];

  const open: SetupIo["open"] = (title) => {
    framed = true;
    if (rich()) draw([[], [span(S_BAR_START, THEME.rule), span(`  ${displayText(title)}`, THEME.strong)]]);
    else output.write(`\n${displayText(title)}\n\n`);
  };
  const log: SetupIo["log"] = (line, kind) => {
    if (!drawn()) output.write(`${displayText(line, true)}\n`);
    else draw(along(line, answered || kind ? [beside(S_BAR)] : [], kind ? S_WARN : S_BAR, kind && THEME.warn));
    answered = false;
  };
  const close: SetupIo["close"] = (words) => {
    if (drawn() && left === "corner") output.write(CORNER);
    if (drawn()) draw([...(left === "air" ? [] : [beside(S_BAR)]), ...along(words, [], S_BAR_END).map((row, at) => (at === 0 ? row : [span(" "), ...row.slice(1)]))]);
    else output.write(`\n${displayText(words, true)}\n`);
    framed = false;
    left = undefined;
  };
  const working: SetupIo["working"] = async (words, task) => {
    const live = drawn() ? new LiveLines(screen) : undefined;
    if (!live) log(words);
    const turn = () => live?.draw([...(answered ? [beside(S_BAR)] : []), [span(turning(), THEME.accent), span(`  ${displayText(words)}`, THEME.muted)]]);
    let stop = () => {};
    const stopped = new Promise<never>((_resolve, reject) => { stop = () => reject(new SetupCancelled()); });
    process.once("SIGINT", stop);
    const timer = setInterval(turn, TURN_MS);
    turn();
    try {
      return await Promise.race([task(), stopped]);
    } finally {
      process.removeListener("SIGINT", stop);
      clearInterval(timer);
      live?.clear();
    }
  };
  const outside: SetupIo["outside"] = async (task) => {
    output.write("\n");
    try {
      return await task();
    } finally {
      output.write("\n");
      answered = false;
    }
  };

  const run = <T>(prompt: (context: PromptContext) => Promise<T | symbol>): Promise<T> => {
    if (!input.isTTY || !input.setRawMode) throw new Error("Setup needs an interactive terminal.");
    const raw = input.isRaw === true;
    const flowing = input.readableFlowing === true;
    const controller = new AbortController();
    // Clack owns this prompt's readline key decoder; dropping the stream also drops unfinished escape or paste sequences.
    const promptInput = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: (mode: boolean) => input.setRawMode!(mode),
    });
    let failure: Error | undefined;
    let settled = false;
    const fail = (error: Error) => {
      failure ??= error;
      controller.abort(failure);
    };
    const cancel = () => fail(new SetupCancelled());
    const forward = (chunk: Buffer | string) => {
      // Ctrl-D and cancellation mid-escape must not wait for a key decoder; prompt input is never copied to its output.
      const interrupted = typeof chunk === "string"
        ? chunk.includes("\u0003") || chunk.includes("\u0004")
        : chunk.includes(3) || chunk.includes(4);
      if (interrupted) cancel();
      else if (!controller.signal.aborted) promptInput.write(chunk);
    };
    const restore = () => {
      input.setRawMode!(raw);
      if (flowing) input.resume();
      else input.pause();
    };
    return (async () => {
      input.on("data", forward);
      input.once("end", cancel);
      input.once("close", cancel);
      input.once("error", fail);
      output.once("error", fail);
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      process.once("exit", restore);
      try {
        if (input.readableEnded || input.destroyed) throw new SetupCancelled();
        const pending = prompt({ input: promptInput, output, signal: controller.signal });
        input.resume();
        const value = await pending;
        settled = true;
        answered = true;
        left = failure ? "corner" : isCancel(value) ? "air" : undefined;
        if (failure) throw failure;
        if (isCancel(value)) throw new SetupCancelled();
        return value as T;
      } catch (error) {
        if (!settled) controller.abort(error);
        throw failure ?? error;
      } finally {
        input.removeListener("data", forward);
        input.removeListener("end", cancel);
        input.removeListener("close", cancel);
        input.removeListener("error", fail);
        output.removeListener("error", fail);
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
        process.removeListener("exit", restore);
        promptInput.destroy();
        restore();
      }
    })();
  };

  const ask: SetupIo["ask"] = (question) => run((context) => rich()
    ? text({ ...context, message: bare(question) })
    : plainText(displayText(question), false, context));
  const secret: SetupIo["secret"] = (question) => run((context) => rich()
    ? password({ ...context, message: bare(question), mask: "*" })
    : plainText(displayText(question), true, context));

  const choose: SetupIo["choose"] = async (question, options, defaultIndex = 0) => {
    if (!options.length) throw new Error("There are no choices available.");
    if (!Number.isInteger(defaultIndex) || defaultIndex < 0 || defaultIndex >= options.length) {
      throw new Error("The default choice is not available.");
    }
    if (rich()) return run((context) => select({
      ...context,
      message: displayText(question),
      options: options.map((label, value) => ({ value, label: choiceLabel(label) })),
      initialValue: defaultIndex,
      maxItems: 7,
    }));

    const pageSize = 20;
    let start = Math.floor(defaultIndex / pageSize) * pageSize;
    for (;;) {
      log(question);
      options.slice(start, start + pageSize).forEach((label, offset) => {
        const index = start + offset;
        log(`  ${index + 1}. ${label}${index === defaultIndex ? " (default)" : ""}`);
      });
      const paged = options.length > pageSize;
      if (paged) log(`Showing ${start + 1}–${Math.min(start + pageSize, options.length)} of ${options.length}. Type n/p for next/previous page.`);
      const answer = (await ask(`Choose 1–${options.length} [${defaultIndex + 1}]: `)).trim();
      if (!answer) return defaultIndex;
      if (paged && /^[np]$/i.test(answer)) {
        start = Math.max(0, Math.min(Math.floor((options.length - 1) / pageSize) * pageSize, start + (answer.toLowerCase() === "n" ? pageSize : -pageSize)));
        continue;
      }
      if (/^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= options.length) return Number(answer) - 1;
      log(`Enter a number from 1 to ${options.length}.`);
    }
  };
  const confirm: SetupIo["confirm"] = async (question, defaultYes = false) => {
    if (rich()) return run((context) => clackConfirm({ ...context, message: displayText(question), initialValue: defaultYes }));
    for (;;) {
      const answer = (await ask(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"}: `)).trim();
      if (!answer) return defaultYes;
      if (/^y(es)?$/i.test(answer)) return true;
      if (/^n(o)?$/i.test(answer)) return false;
      log("Enter yes or no.");
    }
  };
  return { open, close, log, working, outside, ask, secret, choose, confirm };
}
