import mulberry from "../../../docs/themes/mulberry.json";
import { expect, it } from "vitest";
import { themeCssProblem, themeExportSchema } from "../../../shared/theme";
import { accentPalette, contrast, modeOf, parseHex } from "./palette";

const { theme } = mulberry;

it("imports Mulberry without external styles or assets", () => {
  expect(themeExportSchema.parse(mulberry)).toEqual(mulberry);
  expect(themeCssProblem(theme.css)).toBeNull();
});

it.each(["light", "dark"] as const)("keeps Mulberry readable in %s mode", (mode) => {
  const { canvas, accent, colors } = theme[mode];
  expect(modeOf(canvas)).toBe(mode);
  const palette = accentPalette(accent, mode, canvas);
  const readable = (ink: string, ground: string) =>
    expect(contrast(parseHex(ink), parseHex(ground))).toBeGreaterThanOrEqual(4.5);
  // The selected row in the sidebar: the theme's CSS lays a share of the accent over the panel.
  const share = Number(/var\(--color-accent\) (\d+)%/.exec(theme.css)![1]) / 100;
  const over = parseHex(accent);
  const selected = `#${parseHex(colors.panel).map((channel, index) => Math.round(channel + (over[index]! - channel) * share).toString(16).padStart(2, "0")).join("")}`;
  for (const ground of [canvas, colors.panel, colors.composer, selected]) {
    for (const ink of [colors.ink, colors["ink-secondary"], colors["ink-tertiary"], palette["accent-text"]!]) {
      readable(ink, ground);
    }
  }
  readable(colors["bubble-user-ink"], colors["bubble-user"]);
  readable(palette["accent-ink"]!, accent);
});
