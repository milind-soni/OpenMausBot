import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextText, runningText, sayStarted, shortPath, starting, stoppedText } from "./cli-running.ts";
import { person } from "./testing/headless-workspace.ts";

const NOW = new Date(2026, 11, 25, 16, 43).getTime();
const CODE = "FQ2S-9YP8-E72W";
const LINK = `http://127.0.0.1:8799/pair#code=${CODE}`;
const LOG = "/srv/maus data/logs/server-1798197217840-77247.log";
const signIn = { link: LINK, code: CODE, expiresAt: NOW + 10 * 60_000 };
const started = { version: "0.1.217", address: "http://127.0.0.1:8799", opened: true, signIn, log: LOG };
const command = (rest: string) => `openmausbot ${rest}`;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("16:53");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const seen = (columns: number, of = started) => {
  const { screen, terminal, io } = person(columns, 60);
  io.out(runningText(of, terminal));
  io.out(nextText(command, {}, terminal));
  return screen.text();
};

describe("what a guided start shows", () => {
  it("where it opens, the code a browser may ask for, and what there is to do from here", () => {
    expect(seen(90)).toMatchInlineSnapshot(`
      "
       ▐••▌ MausBot is running  0.1.217

            Open   http://127.0.0.1:8799/pair#code=FQ2S-9YP8-E72W
            Code   FQ2S-9YP8-E72W   if your browser asks; works once, until 16:53
            Log    /srv/maus data/logs/server-1798197217840-77247.log

            openmausbot chat    talk to your bots in a terminal
            openmausbot setup   change your AI, or connect a phone
            openmausbot pair    a code for another browser

            Keep this window open. Ctrl+C stops MausBot; your work stays saved."
    `);
  });

  it("the same in a narrow window", () => {
    expect(seen(52)).toMatchInlineSnapshot(`
      "
       ▐••▌ MausBot is running  0.1.217

            Open   http://127.0.0.1:8799/pair#code=FQ2S-9Y
      P8-E72W
            Code   FQ2S-9YP8-E72W
                   if your browser asks; works once, until
                   16:53
            Log    /srv/maus data/logs/server-179819721784
      0-77247.log

            openmausbot chat    talk to your bots in a
                                terminal
            openmausbot setup   change your AI, or connect
                                a phone
            openmausbot pair    a code for another browser

            Keep this window open. Ctrl+C stops MausBot;
            your work stays saved."
    `);
  });

  it("one link where no browser could be opened, since the code is in it", () => {
    expect(seen(110, { ...started, opened: false })).toContain(`Open   ${LINK}   on this computer; works once, until 16:53`);
    expect(seen(90, { ...started, opened: false })).not.toContain("Code ");
  });

  it("never breaks what is there to be copied, whatever the window", () => {
    for (let columns = 40; columns <= 120; columns++) {
      const { terminal } = person(columns, 60);
      const rows = stripVTControlCharacters(`${runningText(started, terminal)}\n${nextText(command, {}, terminal)}`).split("\n");
      for (const value of [LINK, CODE, LOG]) expect(rows.some((row) => row.includes(value)), `${value} at ${columns}`).toBe(true);
      const prose = rows.filter((row) => ![LINK, CODE, LOG, "openmausbot"].some((value) => row.includes(value)));
      expect(Math.max(...prose.map((row) => row.length)), `prose at ${columns}`).toBeLessThanOrEqual(columns);
    }
  });

  it("nothing but words for a terminal that draws nothing", () => {
    const plain = [runningText(started, undefined), nextText(command, {}, undefined), stoppedText("npx openmausbot", undefined)].join("\n");
    expect(plain).not.toContain("\u001b");
    expect(plain).not.toContain("▐");
    expect(plain).toContain("MausBot is running  0.1.217");
    expect(plain).toContain(`Code   ${CODE}   if your browser asks; works once, until 16:53`);
    expect(plain).toContain("MausBot stopped. npx openmausbot starts it again.");
  });

  it("starts nothing and asks for no window to stay open when it ran already", () => {
    const { screen, terminal, io } = person(80, 30);
    io.out(runningText({ already: true, address: started.address, opened: true }, terminal));
    io.out(nextText(command, { already: true }, terminal));
    expect(screen.text()).toContain("MausBot is already running");
    expect(screen.text()).not.toContain("Keep this window open");
  });

  it("the address without a code, and why, when the server gives none", async () => {
    const said: string[] = [];
    await sayStarted({ version: "0.1.217", address: started.address }, { mint: async () => { throw new Error("this shared server gives no codes"); }, open: async () => true }, undefined, (line) => said.push(line));
    expect(said.join("\n")).toContain(`Open   ${started.address}`);
    expect(said.join("\n")).not.toContain("Code ");
    expect(said.at(-1)).toContain("this shared server gives no codes");
  });
});

describe("while it starts", () => {
  it("a face blinks, and is gone once it runs", () => {
    const { screen, terminal } = person(60, 10);
    const settle = starting(terminal, () => { throw new Error("a terminal gets the face"); });
    const faces = Array.from({ length: 12 }, () => { vi.advanceTimersByTime(420); return screen.text().trim(); });
    expect(new Set(faces)).toEqual(new Set(["▐••▌ Starting MausBot…", "▐--▌ Starting MausBot…"]));
    settle();
    expect(screen.text().trim()).toBe("");
    vi.advanceTimersByTime(2_000);
    expect(screen.text().trim()).toBe("");
  });

  it("a line of its own without a terminal", () => {
    const said: string[] = [];
    starting(undefined, (line) => said.push(line))();
    expect(said).toEqual(["Starting MausBot…"]);
  });
});

it("writes the home folder as a shell reads it", () => {
  expect(shortPath("/Users/sam/.openmausbot/logs/a.log", "/Users/sam", "darwin")).toBe("~/.openmausbot/logs/a.log");
  expect(shortPath("/Users/samuel/a.log", "/Users/sam", "darwin")).toBe("/Users/samuel/a.log");
  expect(shortPath("C:\\Users\\sam\\a.log", "C:\\Users\\sam", "win32")).toBe("C:\\Users\\sam\\a.log");
});
