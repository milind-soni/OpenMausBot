import { describe, expect, it } from "vitest";

import { Screen } from "../testing/screen.ts";
import { span, type Line } from "./style.ts";
import { LiveLines, terminalOn, type Terminal } from "./terminal.ts";

function terminal(columns: number, rows: number) {
  const screen = new Screen(columns, rows);
  const drawn: Terminal = { depth: 24, columns: () => screen.columns, rows: () => screen.rows, write: (text) => screen.write(text) };
  return { screen, terminal: drawn };
}
const lines = (...texts: string[]): Line[] => texts.map((text) => [span(text)]);

describe("whose output is a person's terminal", () => {
  const stream = { isTTY: true, columns: 90, rows: 30, write: () => true, getColorDepth: () => 24 } as unknown as Parameters<typeof terminalOn>[0];

  it("is one only when nobody else reads the bytes", () => {
    expect(terminalOn(stream, { TERM: "xterm-256color" })).toMatchObject({ depth: 24 });
    expect(terminalOn({ ...stream, isTTY: false }, {})).toBeUndefined();
    expect(terminalOn(stream, { TERM: "dumb" })).toBeUndefined();
    expect(terminalOn(stream, { CI: "true" })).toBeUndefined();
  });
});

describe("lines that change in place", () => {
  it("replaces what it drew, longer and shorter, and leaves nothing behind", () => {
    const { screen, terminal: person } = terminal(20, 8);
    screen.write("$ openmausbot run\n");
    const live = new LiveLines(person);
    live.draw(lines("Scout", "  reading", "  a third line"));
    expect(screen.cursorShown).toBe(false);
    live.draw(lines("Scout", "done"));
    expect(screen.text()).toBe("$ openmausbot run\nScout\ndone");
    live.clear();
    screen.write("The answer.");
    expect(screen.text()).toBe("$ openmausbot run\nThe answer.");
    expect(screen.cursorShown).toBe(true);
  });

  it("keeps the last column of a line as wide as the window", () => {
    const { screen, terminal: person } = terminal(10, 4);
    const live = new LiveLines(person);
    for (let turn = 0; turn < 3; turn++) live.draw(lines("0123456789", "日本語です"));
    expect(screen.text()).toBe("0123456789\n日本語です");
  });

  it("never draws past the window, so it can always come back to its first line", () => {
    const { screen, terminal: person } = terminal(12, 4);
    screen.write("before\n");
    const live = new LiveLines(person);
    for (let turn = 0; turn < 3; turn++) live.draw(lines(...Array.from({ length: 9 }, (_, at) => `line ${at} and more of it`)));
    live.clear();
    screen.write("after");
    expect(screen.text()).toBe("before\nafter");
  });

  it("puts finished lines above the ones still changing", () => {
    const { screen, terminal: person } = terminal(20, 6);
    const live = new LiveLines(person);
    live.draw(lines("working"));
    live.above(lines("one done", "two done"));
    live.draw(lines("still working"));
    expect(screen.text()).toBe("one done\ntwo done\nstill working");
  });
});
