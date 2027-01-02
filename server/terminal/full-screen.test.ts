import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { person } from "../testing/headless-workspace.ts";
import { FullScreen, type FullScreenEvents } from "./full-screen.ts";
import type { Input } from "./keys.ts";
import { encodeRow, Painter, type Frame } from "./paint.ts";
import { span, type Line } from "./style.ts";
import { textWidth } from "./text.ts";
import { BASE_THEME } from "./theme.ts";

class Keys extends EventEmitter {
  raw = false;
  flowing = false;
  setRawMode(on: boolean) { this.raw = on; }
  setEncoding() { return this; }
  resume() { this.flowing = true; }
  pause() { this.flowing = false; }
  type(bytes: string) { this.emit("data", bytes); }
}

const opened: FullScreen[] = [];
afterEach(() => { for (const screen of opened.splice(0)) screen.close(); });

function sit(columns = 40, rows = 8, events: Partial<FullScreenEvents> = {}) {
  const { screen, terminal } = person(columns, rows);
  const keys = new Keys();
  const inputs: Input[] = [];
  const full = new FullScreen(terminal, keys, { input: (input) => inputs.push(input), invalidate: () => undefined, painted: () => undefined, redraw: () => undefined, gone: () => undefined, ...events });
  opened.push(full);
  return { screen, terminal, keys, inputs, full };
}

const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const WORDS = ["plain", "né", "日本語", "👩‍👩‍👧", "🇮🇳", "❤️", "▐••▌", "", " ", "e\u0301", "a\u001b[2Jb", "\u202erm\u202c"];
const randomLine = (next: () => number): Line => Array.from({ length: Math.floor(next() * 9) }, () =>
  span(WORDS[Math.floor(next() * WORDS.length)]!, next() < 0.4 ? { fg: 0x3366aa, ...(next() < 0.5 ? { bold: true } : {}) } : undefined));

describe("painting a screen", () => {
  it.each([[20, 6], [80, 24], [200, 50]])("shows each frame exactly, at %d by %d", (columns, rows) => {
    const next = seeded(columns * rows);
    const { screen, terminal } = person(columns, rows);
    const [kept, whole] = [new Painter(), person(columns, rows)];
    for (let at = 0; at < 60; at++) {
      const frame: Frame = { rows: Array.from({ length: Math.floor(next() * (rows + 3)) }, () => randomLine(next)), ...(next() < 0.7 ? { cursor: { row: Math.floor(next() * rows), column: Math.floor(next() * columns) } } : {}) };
      terminal.write(kept.paint(frame, columns, rows, 24));
      whole.terminal.write(new Painter().paint(frame, columns, rows, 24));
      expect(screen.lines()).toEqual(whole.screen.lines());
      expect([screen.cursorShown, screen.cursorShown && screen.cursor]).toEqual([whole.screen.cursorShown, whole.screen.cursorShown && whole.screen.cursor]);
    }
    expect([screen.wrapped, whole.screen.wrapped]).toEqual([0, 0]);
  });

  it("writes only the row that changed, and nothing for the same frame", () => {
    const painter = new Painter();
    const frame = (word: string): Frame => ({ rows: [[span("first")], [span(word)], [span("last")]], cursor: { row: 1, column: 2 } });
    painter.paint(frame("one"), 40, 8, 24);
    expect(painter.paint(frame("one"), 40, 8, 24)).toBe("");
    const change = painter.paint(frame("two"), 40, 8, 24);
    expect(change).toContain("two");
    expect(change).not.toMatch(/first|last/);
  });

  it("puts what follows an emoji where it belongs, however wide the terminal draws it", () => {
    const row = encodeRow([span("a👩‍👩‍👧b")], 24);
    expect(row).toBe(`a👩‍👩‍👧\u001b[${textWidth("a👩‍👩‍👧") + 1}Gb`);
    expect(encodeRow([span("日本 ok")], 24)).toBe("日本 ok");
  });
});

describe("holding the whole terminal", () => {
  it("commits only after writing and retries every row after a failed write", () => {
    const painted = vi.fn();
    const { screen, terminal, full } = sit(40, 8, { painted });
    const frame = { rows: [[span("ready")]] };
    full.draw(frame);
    full.open();
    vi.spyOn(terminal, "write").mockImplementationOnce(() => { throw new Error("write failed"); });
    expect(() => full.draw(frame)).toThrow("write failed");
    expect(painted).not.toHaveBeenCalled();
    painted.mockImplementation(() => expect(screen.text()).toBe("ready"));
    full.draw(frame);
    expect(painted).toHaveBeenCalledExactlyOnceWith(frame, 40, 8);
  });

  it("gives everything back as it was", () => {
    const { screen, keys, full } = sit();
    screen.write("$ openmausbot chat");
    full.open();
    full.draw({ rows: [[span("MausBot")]], cursor: { row: 0, column: 3 } });
    full.title("Scout");
    expect([screen.text(), keys.raw, screen.title, [...screen.modes].sort((a, b) => a - b)]).toEqual(["MausBot", true, "Scout", [1004, 1007, 1049, 2004]]);
    full.close();
    full.close();
    expect([screen.text(), screen.cursorShown, keys.raw, keys.flowing, [...screen.modes]]).toEqual(["$ openmausbot chat", true, false, false, []]);
    expect(["data", "end", "error"].map((event) => keys.listenerCount(event))).toEqual([0, 0, 0]);
    full.draw({ rows: [[span("late")]] });
    expect(screen.text()).toBe("$ openmausbot chat");
  });

  it("names the window in words alone, and only when the name is another", () => {
    const { screen, terminal, full } = sit();
    full.open();
    full.title("Scout \u001b\u001b[0m]52;c;SEFDS0VE\u0007\u001b\u001b[0m\\ · MausBot");
    expect(screen.title).toBe("Scout ]52;c;SEFDS0VE\\ · MausBot");
    const write = vi.spyOn(terminal, "write");
    full.title("Mochi · MausBot");
    full.title("Mochi · MausBot");
    expect([screen.title, write.mock.calls.length]).toEqual(["Mochi · MausBot", 1]);
  });

  describe.runIf(process.platform !== "win32")("Ctrl-Z", () => {
    const away = () => {
      vi.useFakeTimers();
      const stopped = vi.spyOn(process, "kill").mockReturnValue(true);
      let redraws = 0;
      const seat = sit(40, 8, { redraw: () => { redraws++; } });
      seat.full.open();
      seat.full.suspend();
      expect([stopped.mock.calls, seat.keys.raw, seat.keys.flowing, [...seat.screen.modes]]).toEqual([[[0, "SIGTSTP"]], false, false, []]);
      return { ...seat, here: () => [seat.keys.raw, seat.keys.flowing, seat.screen.modes.has(1049), redraws, process.listenerCount("SIGCONT")] };
    };
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it("leaves the terminal to the shell, and takes it again once when the shell says so", () => {
      const { terminal, here } = away();
      const write = vi.spyOn(terminal, "write");
      process.emit("SIGCONT", "SIGCONT");
      vi.advanceTimersByTime(1_000);
      expect([here(), write.mock.calls.length]).toEqual([[true, true, true, 1, 0], 1]);
    });

    it("comes back by itself where there is no shell to stop it", () => {
      const { terminal, here } = away();
      const write = vi.spyOn(terminal, "write");
      vi.advanceTimersByTime(1_000);
      expect([here(), write.mock.calls.length]).toEqual([[true, true, true, 1, 0], 1]);
    });

    it("stays away when it ended meanwhile", () => {
      const { full, here } = away();
      full.close();
      vi.advanceTimersByTime(1_000);
      expect(here()).toEqual([false, false, false, 0, 0]);
    });
  });

  it("hands over keys, not the terminal's answers", async () => {
    let redraws = 0;
    const { keys, inputs, full } = sit(40, 8, { redraw: () => { redraws++; } });
    full.open();
    keys.type("\u001b]11;rgb:ffff/ffff/ffff\u001b\\\u001b]10;rgb:0000/0000/0000\u001b\\\u001b[?62c");
    await full.ready;
    expect([inputs, redraws, full.theme === BASE_THEME, full.theme.raised]).toEqual([[], 1, false, { bg: 0xebebeb }]);
    keys.type("a");
    keys.type("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(inputs).toEqual([{ kind: "key", name: "a", text: "a", alone: true }, { kind: "key", name: "escape", alone: true }]);
  });

  it("keeps the terminal's own palette when it never says its colours", async () => {
    const { full } = sit();
    full.open();
    await full.ready;
    expect(full.theme).toBe(BASE_THEME);
  });
});
