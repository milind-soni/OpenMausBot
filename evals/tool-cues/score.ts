import { bareToolName } from "../tool-choice/score.ts";

export interface CueCase {
  id: string;
  /** The tool whose cue this case tests; empty for a request no tool should answer. */
  cue: string;
  /** Whether the bot should use that tool, unasked. */
  use: boolean;
  text: string;
  why: string;
}

export const DRAW_TOOLS = ["show_widget", "show_html", "data_show"];

export interface CueScore {
  pass: boolean;
  used: boolean;
  table: boolean;
}

const MARKDOWN_TABLE = /^\s*\|.*\|\s*\r?\n\s*\|[\s:|-]*-[\s:|-]*\|\s*$/m;

export function scoreCue(testCase: Pick<CueCase, "cue" | "use">, calls: readonly string[], reply = ""): CueScore {
  const names = calls.map(bareToolName);
  const used = testCase.cue !== "" && names.includes(testCase.cue);
  const drew = names.some((name) => DRAW_TOOLS.includes(name));
  const table = MARKDOWN_TABLE.test(reply);
  const draws = testCase.cue === "" || DRAW_TOOLS.includes(testCase.cue);
  const pass = testCase.use ? used && !(draws && table) : !used && !(draws && drew);
  return { pass, used, table };
}
