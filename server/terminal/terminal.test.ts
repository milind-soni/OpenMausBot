import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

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
    live.clear();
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
    live.clear();
  });
});

describe("a program that ends or stops while its lines change", () => {
  afterEach(() => vi.restoreAllMocks());
  const working = () => {
    const { screen, terminal: person } = terminal(20, 6);
    screen.write("$ openmausbot status\n");
    const live = new LiveLines(person);
    live.draw(lines("one", "two"));
    return { screen, live };
  };

  it.runIf(process.platform !== "win32").each(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGTSTP"] as const)("%s finds the lines gone and the cursor back, and then does what it does", (signal) => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const { screen, live } = working();
    process.emit(signal, signal);
    expect([screen.text(), screen.cursorShown]).toEqual(["$ openmausbot status", true]);
    expect(kill.mock.calls).toEqual([[process.pid, signal]]);

    screen.write("$ fg\n");
    live.draw(lines("three"));
    expect([screen.text(), screen.cursorShown]).toEqual(["$ openmausbot status\n$ fg\nthree", false]);
    live.clear();
    expect(process.listeners(signal)).toEqual([]);
  });

  it("leaves a signal to whoever listens for it already", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const stop = vi.fn();
    process.once("SIGINT", stop);
    const { screen, live } = working();
    process.emit("SIGINT", "SIGINT");
    expect([stop.mock.calls.length, kill.mock.calls.length, screen.text()]).toEqual([1, 0, "$ openmausbot status\none\ntwo"]);
    live.clear();
  });

  it.runIf(process.platform !== "win32")("still ends by the signal, as the shell expects", async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { LiveLines } from ${JSON.stringify(new URL("./terminal.ts", import.meta.url).href)};
      const live = new LiveLines({ depth: 1, columns: () => 20, rows: () => 6, write: (text) => process.stdout.write(text) });
      live.draw([[{ text: "working" }]]);
      setInterval(() => undefined, 1_000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    const screen = new Screen(20, 6);
    child.stdout.setEncoding("utf8").on("data", (bytes: string) => {
      screen.write(bytes);
      if (!screen.cursorShown) child.kill("SIGINT");
    });
    expect(await new Promise((resolve) => { child.once("close", (code, signal) => resolve([code, signal])); })).toEqual([null, "SIGINT"]);
    expect([screen.text(), screen.cursorShown]).toEqual(["", true]);
  });
});
