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

export interface CueScore {
  pass: boolean;
  used: boolean;
  table: boolean;
  /** A zip or HTML file was sent where the page should run in the chat. */
  file: boolean;
}

const MARKDOWN_TABLE = /^\s*\|.*\|\s*\r?\n\s*\|[\s:|-]*-[\s:|-]*\|\s*$/m;
const PAGE_FILE = /\.(zip|html?)$/i;

export function scoreCue(testCase: Pick<CueCase, "cue" | "use" | "says">, calls: readonly string[], reply = "", files: readonly string[] = []): CueScore {
  const names = calls.map(bareToolName);
  const used = testCase.cue !== "" && names.includes(testCase.cue);
  const drew = names.some((name) => DRAW_TOOLS.includes(name));
  const table = MARKDOWN_TABLE.test(reply);
  const draws = testCase.cue === "" || DRAW_TOOLS.includes(testCase.cue);
  const file = testCase.cue === "show_html" && files.some((name) => PAGE_FILE.test(name));
  const right = !testCase.says || new RegExp(testCase.says, "i").test(reply);
  const pass = testCase.use ? used && right && !file && !(draws && table) : !used && !(draws && drew);
  return { pass, used, table, file };
}
