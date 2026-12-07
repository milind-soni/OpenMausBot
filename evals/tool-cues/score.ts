import { bareToolName } from "../tool-choice/score.ts";

export interface CueCase {
  id: string;
  /** The tool whose cue this case tests; empty for a request no tool should answer. */
  cue: string;
  /** Whether the bot should use that tool, unasked. */
  use: boolean;
  text: string;
  why: string;
  /** A right answer matches this, ignoring case. */
  says?: string;
}

export const DRAW_TOOLS = ["show_widget", "show_html", "data_show"];
export const CUED_TOOLS = [...DRAW_TOOLS, "attach_file", "start_thread", "coordinate_bots"];

export interface CueTurn {
  calls: readonly string[];
  /** The calls the tool refused or that failed, one entry per failed call. */
  failed?: readonly string[];
  reply?: string;
  files?: readonly string[];
  /** False when the turn had not ended by the deadline. */
  finished?: boolean;
}

export interface CueScore {
  pass: boolean;
  used: boolean;
  table: boolean;
  /** A zip or HTML file was sent where the page should run in the chat. */
  file: boolean;
  finished: boolean;
}

const MARKDOWN_TABLE = /^\s*\|.*\|\s*\r?\n\s*\|[\s:|-]*-[\s:|-]*\|\s*$/m;
const PAGE_FILE = /\.(zip|html?)$/i;

export function scoreCue(testCase: Pick<CueCase, "cue" | "use" | "says">, turn: CueTurn): CueScore {
  const names = turn.calls.map(bareToolName);
  const failed = (turn.failed ?? []).map(bareToolName);
  const finished = turn.finished ?? true;
  const count = (list: readonly string[], name: string) => list.filter((entry) => entry === name).length;
  const used = testCase.cue !== "" && names.includes(testCase.cue);
  const landed = used && count(names, testCase.cue) > count(failed, testCase.cue);
  const drew = names.some((name) => DRAW_TOOLS.includes(name));
  const table = MARKDOWN_TABLE.test(turn.reply ?? "");
  const draws = testCase.cue === "" || DRAW_TOOLS.includes(testCase.cue);
  const file = testCase.cue === "show_html" && (turn.files ?? []).some((name) => PAGE_FILE.test(name));
  const cued = testCase.cue === "" && names.some((name) => CUED_TOOLS.includes(name));
  const right = !testCase.says || new RegExp(testCase.says, "i").test(turn.reply ?? "");
  const pass = finished && (testCase.use ? landed && right && !file && !(draws && table) : !used && !cued && !(draws && drew));
  return { pass, used, table, file, finished };
}

/** The middle value, or the mean of the two middle values when there is an even number; 0 for none. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return !sorted.length ? 0 : sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}
