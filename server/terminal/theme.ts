import { channels, type Style } from "./style.ts";

export interface Theme {
  /** The terminal's own ground, once it is known. */
  ground?: number;
  muted: Style;
  accent: Style;
  good: Style;
  warn: Style;
  bad: Style;
  strong: Style;
  code: Style;
  link: Style;
  rule: Style;
  /** The ground of a code block, a bubble and the selected row; none when the terminal's own ground is unknown. */
  block: Style;
  raised: Style;
  selected: Style;
  syntax: { keyword: Style; string: Style; number: Style; comment: Style; added: Style; removed: Style };
}

/** Uses the terminal's own palette only, so it reads on any ground. */
export const BASE_THEME: Theme = {
  muted: { dim: true },
  accent: { fg: "cyan" },
  good: { fg: "green" },
  warn: { fg: "yellow" },
  bad: { fg: "red" },
  strong: { bold: true },
  code: { fg: "cyan" },
  link: { underline: true },
  rule: { dim: true },
  block: {},
  raised: {},
  selected: { inverse: true },
  syntax: { keyword: { fg: "magenta" }, string: { fg: "green" }, number: { fg: "cyan" }, comment: { dim: true, italic: true }, added: { fg: "green" }, removed: { fg: "red" } },
};

export const mix = (from: number, to: number, share: number): number => {
  const [a, b] = [channels(from), channels(to)];
  return a.reduce((rgb, value, at) => (rgb << 8) | Math.round(value + (b[at]! - value) * share), 0);
};

const linear = (value: number): number => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
export const luminance = (rgb: number): number => {
  const [r, g, b] = channels(rgb);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};

/** Shades mixed from the terminal's own ground and ink, once it has said what they are. */
export function themeOn(ground: number, ink: number): Theme {
  const shade = (share: number) => mix(ground, ink, share);
  const light = luminance(ground) > 0.4;
  const accent = light ? 0x0b63ce : 0x6cb2ff;
  const muted = { fg: shade(light ? 0.62 : 0.58) };
  return {
    ...BASE_THEME,
    ground,
    muted,
    accent: { fg: accent },
    good: { fg: light ? 0x17703c : 0x38d591 },
    warn: { fg: light ? 0x8a5a00 : 0xffb340 },
    bad: { fg: light ? 0xc0292b : 0xff6b78 },
    code: { bg: shade(0.1) },
    link: { fg: accent, underline: true },
    rule: { fg: shade(0.22) },
    block: { bg: shade(0.05) },
    raised: { bg: shade(0.08) },
    selected: { bg: shade(0.13) },
    syntax: {
      keyword: { fg: light ? 0x8431b5 : 0xc792ea },
      string: { fg: light ? 0x17703c : 0x9fd88a },
      number: { fg: light ? 0x9a4a00 : 0xf7a86c },
      comment: { ...muted, italic: true },
      added: { fg: light ? 0x17703c : 0x38d591 },
      removed: { fg: light ? 0xc0292b : 0xff6b78 },
    },
  };
}
