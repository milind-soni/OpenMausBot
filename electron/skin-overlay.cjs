// The native chrome CSS cannot reach (the Windows caption-button overlay accepts no alpha, so opaque hex).
// Keep in step with src/styles.css and src/lib/skins.ts.
"use strict";

const SKIN_CHROME = Object.freeze({
  midnight: Object.freeze({ color: "#171717", symbolColor: "#b5b5b5" }),
  atelier: Object.freeze({ color: "#f5f1eb", symbolColor: "#6b6559" }),
  foundry: Object.freeze({ color: "#100e0b", symbolColor: "#b0a696" }),
  lagoon: Object.freeze({ color: "#dfeceb", symbolColor: "#4d5c5b" }),
  graphite: Object.freeze({ color: "#111214", symbolColor: "#b3b8c2" }),
  linen: Object.freeze({ color: "#eceff3", symbolColor: "#59616c" }),
  dusk: Object.freeze({ color: "#121014", symbolColor: "#b9afbd" }),
  daylight: Object.freeze({ color: "#ffffff", symbolColor: "#575757" }),
  meadow: Object.freeze({ color: "#ffffff", symbolColor: "#4d5a52" }),
  pop: Object.freeze({ color: "#fdf5ea", symbolColor: "#3a322d" }),
  halloween: Object.freeze({ color: "#110d16", symbolColor: "#c2b3cc" }),
  diwali: Object.freeze({ color: "#100d1f", symbolColor: "#cdbfdc" }),
  christmas: Object.freeze({ color: "#0c1517", symbolColor: "#b9c9cc" }),
  "christmas-day": Object.freeze({ color: "#f8fbfc", symbolColor: "#4f5d60" }),
  aurora: Object.freeze({ color: "#0b0c0b", symbolColor: "#b4bab4" }),
  // Daylight and Midnight in their colours from before the Simple mode pass.
  "classic-daylight": Object.freeze({ color: "#fcfcfc", symbolColor: "#575757" }),
  "classic-midnight": Object.freeze({ color: "#121212", symbolColor: "#b5b5b5" }),
});

/** The theme tokens a small page of the desktop app itself paints with, since styles.css does not reach it. */
const SKIN_TOKENS = Object.freeze({
  midnight: Object.freeze({ menu: "#1f1f1f", hairline: "#383838", ink: "#f5f5f5", inkSecondary: "#f5f5f5a8", accent: "#1084fe" }),
  atelier: Object.freeze({ menu: "#ffffff", hairline: "#c8bda8", ink: "#1a1a18", inkSecondary: "#6b6559", accent: "#a05f25" }),
  foundry: Object.freeze({ menu: "#1e1a14", hairline: "#3d3529", ink: "#f4efe4", inkSecondary: "#b0a696", accent: "#d99a3e" }),
  lagoon: Object.freeze({ menu: "#ffffff", hairline: "#aebfbd", ink: "#14201f", inkSecondary: "#4d5c5b", accent: "#11736d" }),
  graphite: Object.freeze({ menu: "#22252a", hairline: "#3b4048", ink: "#f2f4f7", inkSecondary: "#b3b8c2", accent: "#4f75a2" }),
  linen: Object.freeze({ menu: "#ffffff", hairline: "#b4bbc5", ink: "#1d2229", inkSecondary: "#59616c", accent: "#355f8a" }),
  dusk: Object.freeze({ menu: "#231f27", hairline: "#403847", ink: "#f4eff6", inkSecondary: "#b9afbd", accent: "#765683" }),
  daylight: Object.freeze({ menu: "#ffffff", hairline: "#0b0b0c3d", ink: "#0b0b0c", inkSecondary: "#0b0b0ca3", accent: "#126fd4" }),
  meadow: Object.freeze({ menu: "#ffffff", hairline: "#c9d3cc", ink: "#0f1a13", inkSecondary: "#3e4a42", accent: "#1a7a48" }),
  pop: Object.freeze({ menu: "#ffffff", hairline: "#1b1613", ink: "#1b1613", inkSecondary: "#3a322d", accent: "#7f52f0" }),
  halloween: Object.freeze({ menu: "#1e1827", hairline: "#3b3048", ink: "#f8efe2", inkSecondary: "#c2b3cc", accent: "#ff7f1f" }),
  diwali: Object.freeze({ menu: "#1d1834", hairline: "#392f5a", ink: "#fff3e0", inkSecondary: "#cdbfdc", accent: "#ffb22e" }),
  christmas: Object.freeze({ menu: "#172427", hairline: "#2e4043", ink: "#f3f7f5", inkSecondary: "#b9c9cc", accent: "#f0484e" }),
  "christmas-day": Object.freeze({ menu: "#ffffff", hairline: "#c4d0d5", ink: "#13201f", inkSecondary: "#3d4b4d", accent: "#c62a31" }),
  aurora: Object.freeze({ menu: "#1a1c1a", hairline: "#343834", ink: "#f2f5f2", inkSecondary: "#f2f5f2a8", accent: "#3ccf73" }),
  "classic-daylight": Object.freeze({ menu: "#ffffff", hairline: "#1c1c1c3d", ink: "#1c1c1c", inkSecondary: "#1c1c1cad", accent: "#126fd4" }),
  "classic-midnight": Object.freeze({ menu: "#1f1f1f", hairline: "#383838", ink: "#f5f5f5", inkSecondary: "#f5f5f5a8", accent: "#1084fe" }),
});

const DEFAULT_SKIN = "midnight";

function skinChrome(skin) {
  return Object.hasOwn(SKIN_CHROME, skin) ? SKIN_CHROME[skin] : SKIN_CHROME[DEFAULT_SKIN];
}

function isKnownSkin(skin) {
  return Object.hasOwn(SKIN_CHROME, skin);
}

/** A light skin: its page colour is nearer white than black. */
function skinIsLight(skin) {
  const hex = skinChrome(skin).color;
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 127.5;
}

module.exports = { SKIN_CHROME, SKIN_TOKENS, DEFAULT_SKIN, skinChrome, isKnownSkin, skinIsLight };
