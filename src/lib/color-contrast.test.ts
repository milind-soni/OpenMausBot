import { describe, expect, it } from "vitest";
import { contrastRatio, toneForSurface, fromOklch, parseHex, toOklch } from "./color-contrast";
import { MAUS_COLORS } from "./mascot";

describe("toneForSurface", () => {
  it("uses a darker tone when even white misses the target", () => {
    const tone = toneForSurface("#999999", "#999999");
    expect(contrastRatio(tone, "#999999")).toBeGreaterThanOrEqual(4.5);
    expect(tone).not.toBe("#000000");
  });

  it("preserves a readable tone and uses the highest contrast when the target is impossible", () => {
    expect(toneForSurface("#eeeeee", "#000000")).toBe("#eeeeee");
    expect(toneForSurface("#777777", "#777777", 21)).toBe("#000000");
    expect(toneForSurface("#444444", "#444444", 21)).toBe("#ffffff");
  });
});

describe("oklch", () => {
  it.each(Object.entries(MAUS_COLORS))("round-trips %s through OKLCH", (_name, hex) => {
    const back = parseHex(fromOklch(toOklch(hex)));
    const want = parseHex(hex);
    expect(Math.abs(back.r - want.r)).toBeLessThanOrEqual(1);
    expect(Math.abs(back.g - want.g)).toBeLessThanOrEqual(1);
    expect(Math.abs(back.b - want.b)).toBeLessThanOrEqual(1);
  });

  it("reads white and black at the ends of lightness with no chroma", () => {
    expect(toOklch("#ffffff").l).toBeCloseTo(1, 3);
    expect(toOklch("#000000").l).toBeCloseTo(0, 3);
    expect(toOklch("#808080").c).toBeLessThan(0.001);
  });

  it("gives up chroma, not lightness or hue, to stay inside sRGB", () => {
    const wanted = { l: 0.5, c: 0.4, h: 145 };
    const got = toOklch(fromOklch(wanted));
    expect(got.l).toBeCloseTo(wanted.l, 2);
    expect(Math.abs(got.h - wanted.h)).toBeLessThan(2);
    expect(got.c).toBeLessThan(wanted.c);
  });
});
