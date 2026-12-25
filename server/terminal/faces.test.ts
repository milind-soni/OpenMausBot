import { describe, expect, it } from "vitest";

import { botColour, face, FACE_WIDTH, type Mood } from "./faces.ts";
import { lineText, lineWidth } from "./style.ts";

describe("a bot's face in the terminal", () => {
  it("wears the app's own colours", () => {
    expect(botColour({ color: "blue" })).toBe(0x377fe6);
    expect(botColour({ color: "blue", mascotBodyColor: "#ff8800" })).toBe(0xff8800);
    expect(botColour({ color: "no such colour" })).toBe(botColour({ color: "green" }));
  });

  it("keeps its width in every mood, and blinks only while it works", () => {
    const frames = (mood: Mood) => new Set(Array.from({ length: 12 }, (_, tick) => lineText(face(0x009957, mood, tick))));
    for (const mood of ["idle", "working", "waiting", "failed", "paused"] as const) {
      expect(lineWidth(face(0x009957, mood))).toBe(FACE_WIDTH);
      expect(frames(mood).size).toBe(mood === "working" ? 2 : 1);
    }
  });
});
