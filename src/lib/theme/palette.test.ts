import { describe, expect, it } from "vitest";

import { accentPalette, canvasPalette, contrast, modeOf, parseHex } from "./palette";

describe("canvasPalette", () => {
  it.each([["#0b1020", "dark"], ["#1e1e2e", "dark"], ["#fdf6e3", "light"], ["#ffffff", "light"], ["#3a5f0b", "dark"]] as const)(
    "%s reads as %s and keeps its text readable", (canvas, mode) => {
      expect(modeOf(canvas)).toBe(mode);
      const palette = canvasPalette(canvas, mode);
      expect(palette.app).toBe(canvas);
      expect(contrast(parseHex(palette.ink!), parseHex(canvas))).toBeGreaterThanOrEqual(7);
      expect(contrast(parseHex(palette["ink-secondary"]!), parseHex(palette["raised-hover"]!))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(parseHex(palette["ink-tertiary"]!), parseHex(palette["raised-hover"]!))).toBeGreaterThanOrEqual(4.5);
    });
});

it("gives an accent readable text, focus and border roles on resting and hover grounds", () => {
  for (const [mode, grounds] of [["light", ["#ffffff", "#f4f4f4", "#e5e5e5"]], ["dark", ["#121212", "#1f1f1f", "#343434", "#404040"]]] as const) {
    const palette = accentPalette("#ffd400", mode, grounds[0], grounds.slice(1));
    expect(palette["accent-ink"]).toBe("#111111");
    for (const ground of grounds) {
      expect(contrast(parseHex(palette["accent-text"]!), parseHex(ground))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(parseHex(palette.focus!), parseHex(ground))).toBeGreaterThanOrEqual(3);
      expect(contrast(parseHex(palette["accent-border"]!), parseHex(ground))).toBeGreaterThanOrEqual(3);
    }
  }
  expect(accentPalette("#5b21b6", "dark", "#0b1020")["accent-ink"]).toBe("#ffffff");
});

describe("the guide's picture background", () => {
  it("lays enough of the canvas over a picture that main text stays at 4.5:1 over a black or white pixel, light and dark", async () => {
    const { themeGuide } = await import("../../../shared/theme");
    const veil = Number(/color-mix\(in srgb, var\(--color-app\) (\d+)%, transparent\)/.exec(themeGuide())![1]) / 100;
    // The default light and dark skins' ground and main text (src/styles.css, daylight and midnight).
    for (const [app, ink] of [["#fcfcfc", "#1c1c1c"], ["#121212", "#f5f5f5"]] as const) {
      for (const pixel of [[0, 0, 0], [255, 255, 255]] as const) {
        const seen = parseHex(app).map((channel, index) => veil * channel + (1 - veil) * pixel[index]!) as [number, number, number];
        expect(contrast(parseHex(ink), seen), `${ink} on ${app} over ${pixel}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
