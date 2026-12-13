import { describe, expect, it } from "vitest";

import { menuTopOnScreen } from "./menu-on-screen";

describe("a menu's place on screen", () => {
  it("stays where it was asked for while it fits", () => {
    expect(menuTopOnScreen(120, 300, 720)).toBe(120);
  });

  it("moves up when it would run past the bottom, and never above the top", () => {
    expect(menuTopOnScreen(400, 500, 720)).toBe(212);
    expect(menuTopOnScreen(40, 900, 720)).toBe(8);
  });
});
