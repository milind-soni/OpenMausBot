import { describe, expect, it } from "vitest";

import { lineText, lineWidth, span, type Line } from "../terminal/style.ts";
import { BASE_THEME } from "../terminal/theme.ts";
import { ago, columnsFor, decorated, elapsed, errorLines, onDay, prose } from "./view.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const coloured = (line: Line) => line.filter((part) => part.style?.fg === BASE_THEME.accent.fg).map((part) => part.text);

describe("times", () => {
  it("are short, and exact only for a clock that runs", () => {
    expect([elapsed(900), elapsed(64_000), elapsed(64_000, true), elapsed(HOUR + 5 * MINUTE), elapsed(50 * HOUR), elapsed(-5)]).toEqual(["0s", "1m", "1m 04s", "1h 05m", "2d", "0s"]);
    const now = Date.parse("2026-12-25T12:00:00Z");
    expect([ago(null, now), ago(now - 5_000, now), ago(now - 5 * MINUTE, now), ago(now - 26 * HOUR, now), ago(now - 20 * 24 * HOUR, now)]).toEqual(["", "just now", "5m ago", "1d ago", "5 Dec"]);
    expect(onDay(Date.parse("2027-03-25T12:00:00Z"), now)).toBe("25 Mar 2027");
  });
});

describe("rows in columns", () => {
  const rows = [["Scout", "Compare the prices of Acme and Birch", "12s"], ["日本", "", "1m 04s"]].map((row) => row.map((text): Line => (text ? [span(text)] : [])));

  it("line up, whatever is in them, and give way where they may", () => {
    const wide = columnsFor(rows, 80, [{}, { flex: true }, { right: true }]);
    expect(rows.map((row) => lineText(wide(row)))).toEqual(["Scout  Compare the prices of Acme and Birch     12s", "日本                                         1m 04s"]);
    const narrow = columnsFor(rows, 30, [{}, { flex: true }, { right: true }]);
    expect(rows.map((row) => lineText(narrow(row)))).toEqual(["Scout  Compare the pr…     12s", "日本                    1m 04s"]);
    for (const row of rows) expect(lineWidth(narrow(row))).toBeLessThanOrEqual(30);
  });

  it("take no room for a column that is empty in all of them", () => {
    const layout = columnsFor([[[span("a")], [], [span("b")]]], 40, [{}, {}, {}]);
    expect(lineText(layout([[span("a")], [], [span("b")]]))).toBe("a  b");
  });
});

describe("sentences", () => {
  it.each([
    ["Sign in with openmausbot login", ["openmausbot login"]],
    ["run openmausbot help run, or put -- before text", ["openmausbot help run"]],
    ["openmausbot help all lists everything", ["openmausbot help all"]],
    ["add it with `openmausbot engine set KIND --key-env VAR`.", ["openmausbot engine set KIND --key-env VAR"]],
    ['openmausbot bots resume "Room Lead" lets it work again', ['openmausbot bots resume "Room Lead"']],
    ["openmausbot run --thread 9725008f \"…\"", ["openmausbot run --thread 9725008f \"…\""]],
    ["OpenMausBot is running", []],
  ])("set the command apart in: %s", (sentence, commands) => {
    expect(coloured(prose(sentence))).toEqual(commands);
    expect(lineText(prose(sentence))).toBe(sentence.replace(/`/g, ""));
  });

  it("start with a capital in an error, unless the first word is a command", () => {
    const said = (message: string, hint?: string, exitCode = 1) => errorLines({ message, hint, exitCode }, 100).map(lineText);
    expect(said("no bot named Scuot", "did you mean Scout? openmausbot status lists them")).toEqual([" ✗ No bot named Scuot", "   Did you mean Scout? openmausbot status lists them"]);
    expect(said("run has no option --bto", "run openmausbot help run")).toEqual([" ✗ run has no option --bto", "   Run openmausbot help run"]);
    expect(said("stopped waiting", undefined, 130)).toEqual([" · Stopped waiting"]);
  });

  it("hang under their mark when they are long", () => {
    expect(decorated(["warning: the file names a bot twice", "  indented"], 20).map(lineText)).toEqual([" ! the file names a", "   bot twice", "   indented"]);
  });
});
