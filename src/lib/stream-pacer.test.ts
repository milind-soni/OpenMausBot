import { describe, expect, it } from "vitest";
import { nextPacedLength, wordBoundary } from "./stream-pacer";

const drain = (text: string, dt = 16) => {
  const goal = wordBoundary(text, false);
  const cuts: number[] = [];
  for (let shown = 0; shown < goal && cuts.length < 500;) cuts.push((shown = nextPacedLength(shown, text, goal, dt)));
  return cuts;
};

describe("nextPacedLength", () => {
  it("drains a burst over frames, stopping only just after a space", () => {
    const text = "Here is a smooth streaming sentence with several words arriving in one chunk. ".repeat(4);
    const cuts = drain(text);
    expect(cuts.length).toBeGreaterThan(1);
    expect(cuts.at(-1)).toBe(text.length);
    for (const cut of cuts) expect(text[cut - 1]).toMatch(/[ \n]/);
  });

  it("closes a large burst in a handful of frames", () => {
    const cuts = drain("word ".repeat(400));
    expect(cuts.length).toBeLessThan(35);
  });

  it("shows everything up to the goal when no space lies ahead", () => {
    const text = `See [the docs](https://example.com/${"a".repeat(200)}) `;
    expect(nextPacedLength(4, text, text.length, 16)).toBe(text.length);
  });

  it("never cuts before a mark or joiner that belongs to the character before it", () => {
    const text = `ab ́cd ${"x".repeat(40)} `;
    const cut = nextPacedLength(0, text, text.length, 4);
    expect(cut === text.length || !/^[́‍]/.test(text.slice(cut))).toBe(true);
  });

  it("stays put when already caught up", () => {
    expect(nextPacedLength(10, "hello test ", 10, 16)).toBe(10);
  });
});

describe("wordBoundary", () => {
  it("cuts just after the last space or line break while streaming, and nowhere once done", () => {
    expect(wordBoundary("one two thr", false)).toBe(8);
    expect(wordBoundary("one\ntwo", false)).toBe(4);
    expect(wordBoundary("unbroken", false)).toBe(0);
    expect(wordBoundary("one two thr", true)).toBe(11);
  });
});
