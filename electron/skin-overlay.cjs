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

module.exports = { SKIN_CHROME, DEFAULT_SKIN, skinChrome, isKnownSkin, skinIsLight };
