import { describe, expect, it } from "vitest";

import { inkOn } from "./BotRole";

describe("filled role badge text", () => {
  it.each([
    ["#009957", "#111111"], // Maus green: white would be about 3.7:1
    ["#377fe6", "#111111"],
    ["#d8a729", "#111111"],
    ["#8057c8", "#ffffff"],
    ["#000000", "#ffffff"],
    ["#ffffff", "#111111"],
  ])("picks the higher-contrast ink on %s", (background, ink) => {
    expect(inkOn(background)).toBe(ink);
  });
});
