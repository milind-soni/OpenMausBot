import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { person } from "../testing/headless-workspace.ts";
import { Output, type HeadlessIo } from "./output.ts";
import { changed, view } from "./view.ts";

const KEY = "sk-ant-abcdefghijklmnopqrstuv0123";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("what goes to a person's terminal", () => {
  it("turns while they wait, and is gone when the answer comes", async () => {
    const { screen, io } = person(60);
    const output = new Output(io, {});
    output.working("Waiting for Scout…");
    const first = screen.text();
    vi.advanceTimersByTime(100);
    expect(first).toMatch(/^ \S Waiting for Scout…$/);
    expect(screen.text()).not.toBe(first);
    output.progress({ event: "download", percent: 40 }, "Downloading, 40%");
    vi.advanceTimersByTime(100);
    expect(screen.text()).toMatch(/^ \S Downloading, 40%$/);
    await output.result({ result: {}, human: [], view: changed("Saved to out", ["openmausbot status shows it"]) });
    expect(screen.text()).toBe(" ✓ Saved to out\n   openmausbot status shows it");
    expect([screen.cursorShown, vi.getTimerCount()]).toEqual([true, 0]);
  });

  it("clears that line before an error or a note too", () => {
    const { screen, io } = person(60);
    const output = new Output(io, {});
    output.working("Waiting…");
    output.notice({ event: "warning" }, "warning: the file has no version");
    output.working("Waiting…");
    output.error({ message: "no bots to export", exitCode: 1 } as any);
    expect(screen.text()).toBe(" ! the file has no version\n ✗ No bots to export");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps secrets out of every way to print", async () => {
    const { screen, io } = person(120);
    const output = new Output(io, {});
    output.working(`Reading ${KEY}`);
    const working = screen.text();
    output.say(`Read ${KEY}`);
    await output.result({ result: {}, human: [], view: view({ key: KEY }, (of) => [[{ text: `The key is ${of.key}` }]]) });
    await output.result({ result: {}, human: [`It is ${KEY}`] });
    output.error({ message: `refused ${KEY}`, hint: `try ${KEY}`, exitCode: 1 } as any);
    expect(`${working}\n${screen.text()}`).not.toContain(KEY);
    expect(screen.text().match(/redacted/g)).toHaveLength(5);
  });

  it("draws nothing for a script, and nothing at all with --quiet", () => {
    const err: string[] = [];
    const io: HeadlessIo = { out: () => undefined, err: (text) => err.push(text), readStdin: async () => "" };
    const script = new Output(io, {});
    script.working("Waiting…");
    script.progress({ event: "job", state: "running" }, "Working");
    expect(err).toEqual(['{"event":"job","state":"running"}']);
    const { screen, io: terminal } = person(60);
    const quiet = new Output(terminal, { quiet: true });
    quiet.working("Waiting…");
    quiet.progress({ event: "job" }, "Working");
    expect(screen.text()).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });
});
