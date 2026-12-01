import { describe, expect, it } from "vitest";
import { nextPacedLength } from "./stream-pacer";

describe("nextPacedLength", () => {
  it("drains bursts across frames on word boundaries and never tears mid-word", () => {
    const text = "Here is a smooth streaming sentence with several words arriving in one chunk. ";
    let shown = 0;
    const steps: string[] = [];
    while (shown < text.length) {
      shown = nextPacedLength(shown, text, 16);
      steps.push(text.slice(0, shown));
    }
    expect(steps.length).toBeGreaterThan(1);
    expect(steps.at(-1)).toBe(text);
    for (const step of steps.slice(0, -1)) {
      expect(step).toMatch(/\s$/);
    }
  });

  it("scales up for large bursts so streaming stays close to live", () => {
    const huge = "word ".repeat(400);
    let shown = 0;
    let frames = 0;
    while (shown < huge.length && frames < 40) {
      shown = nextPacedLength(shown, huge, 16);
      frames += 1;
    }
    expect(shown).toBe(huge.length);
    expect(frames).toBeLessThan(35);
  });

  it("returns target length immediately when already caught up", () => {
    expect(nextPacedLength(10, "hello test", 16)).toBe(10);
    expect(nextPacedLength(20, "short", 16)).toBe(5);
  });
});
