import { describe, expect, it } from "vitest";
import { dropdownPosition } from "./Select";

const viewport = { width: 1000, height: 800 };
const anchor = (left: number, top: number, width = 200, height = 32) => ({ left, top, right: left + width, bottom: top + height });

describe("dropdownPosition", () => {
  it("opens below the button on its start edge", () => {
    expect(dropdownPosition(anchor(100, 100), { width: 240, height: 200 }, viewport)).toEqual({ left: 100, top: 136, maxHeight: 320 });
    expect(dropdownPosition(anchor(100, 100), { width: 240, height: 200 }, viewport, true), "right to left").toEqual({ left: 60, top: 136, maxHeight: 320 });
  });

  it("opens above when there is more room there, and never runs off the screen", () => {
    expect(dropdownPosition(anchor(100, 700), { width: 240, height: 300 }, viewport)).toEqual({ left: 100, top: 396, maxHeight: 320 });
    expect(dropdownPosition(anchor(900, 100), { width: 240, height: 100 }, viewport).left).toBe(752);
    expect(dropdownPosition(anchor(0, 100), { width: 240, height: 100 }, viewport, true).left).toBe(8);
    const tight = dropdownPosition(anchor(100, 380, 200, 32), { width: 240, height: 600 }, { width: 1000, height: 800 });
    expect(tight.maxHeight).toBe(320);
  });
});
