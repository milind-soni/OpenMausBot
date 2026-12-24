import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { SKIN_CHROME, SKIN_TOKENS, DEFAULT_SKIN, skinChrome, isKnownSkin, skinIsLight } = require("./skin-overlay.cjs");

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../src/styles.css"), "utf8");
const skinIds = readFileSync(join(here, "../src/lib/skins.ts"), "utf8");

function cssToken(skin, name) {
  const block = css.match(new RegExp(`\\[data-skin="${skin}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  return block.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]+)`))?.[1]?.toLowerCase() ?? null;
}

describe("skin overlay chrome", () => {
  it("covers exactly the skins the renderer ships", () => {
    // SKIN_IDS (src/lib/skins.ts) is the source of truth: a skin without a chrome entry keeps the previous caption colour.
    const registered = [...skinIds.matchAll(/"([a-z-]+)"/g)]
      .map(([, id]) => id)
      .filter((id) => css.includes(`[data-skin="${id}"]`));
    expect(new Set(registered)).toEqual(new Set(Object.keys(SKIN_CHROME)));
  });

  it("matches each skin's --color-app (the header strip is bg-app)", () => {
    for (const [skin, chrome] of Object.entries(SKIN_CHROME)) {
      expect(chrome.color.toLowerCase()).toBe(cssToken(skin, "--color-app"));
    }
  });

  it("has the tokens each skin gives a page of the desktop app", () => {
    expect(Object.keys(SKIN_TOKENS)).toEqual(Object.keys(SKIN_CHROME));
    for (const [skin, tokens] of Object.entries(SKIN_TOKENS)) {
      expect(tokens, skin).toEqual(Object.fromEntries(["menu", "hairline", "ink", "inkSecondary", "accent"]
        .map((role) => [role, cssToken(skin, `--color-${role.replace("S", "-s")}`)])));
    }
  });

  it("tells light skins from dark ones as the renderer's --code-color-scheme does", () => {
    for (const skin of Object.keys(SKIN_CHROME)) {
      const scheme = css.match(new RegExp(`\\[data-skin="${skin}"\\]\\s*\\{[^}]*--code-color-scheme:\\s*(light|dark)`))?.[1];
      expect(skinIsLight(skin) ? "light" : "dark", skin).toBe(scheme);
    }
  });

  it("uses opaque symbol colours the overlay can accept", () => {
    // The Windows overlay rejects alpha, so every symbolColor is plain 6-digit hex.
    for (const chrome of Object.values(SKIN_CHROME)) {
      expect(chrome.symbolColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("falls back to the default skin for anything unknown, never throwing", () => {
    expect(isKnownSkin("midnight")).toBe(true);
    expect(isKnownSkin("does-not-exist")).toBe(false);
    expect(isKnownSkin(undefined)).toBe(false);
    expect(isKnownSkin(42)).toBe(false);
    expect(skinChrome("does-not-exist")).toEqual(SKIN_CHROME[DEFAULT_SKIN]);
    expect(skinChrome(null)).toEqual(SKIN_CHROME[DEFAULT_SKIN]);
  });

  it("paints Meadow's white page behind the caption buttons", () => {
    expect(skinChrome("meadow")).toEqual({ color: "#ffffff", symbolColor: "#4d5a52" });
    expect(isKnownSkin("meadow")).toBe(true);
  });

  it("paints Pop's cream page behind the caption buttons", () => {
    expect(skinChrome("pop")).toEqual({ color: "#fdf5ea", symbolColor: "#3a322d" });
    expect(isKnownSkin("pop")).toBe(true);
  });

  it("paints Halloween's plum ground behind the caption buttons", () => {
    expect(skinChrome("halloween")).toEqual({ color: "#110d16", symbolColor: "#c2b3cc" });
    expect(isKnownSkin("halloween")).toBe(true);
  });

  it("paints Diwali's indigo ground behind the caption buttons", () => {
    expect(skinChrome("diwali")).toEqual({ color: "#100d1f", symbolColor: "#cdbfdc" });
    expect(isKnownSkin("diwali")).toBe(true);
  });

  it("paints Christmas's pine-night ground behind the caption buttons", () => {
    expect(skinChrome("christmas")).toEqual({ color: "#0c1517", symbolColor: "#b9c9cc" });
    expect(isKnownSkin("christmas")).toBe(true);
  });

  it("paints Christmas Day's snow-white ground behind the caption buttons", () => {
    expect(skinChrome("christmas-day")).toEqual({ color: "#f8fbfc", symbolColor: "#4f5d60" });
    expect(isKnownSkin("christmas-day")).toBe(true);
  });

  it("paints the Classic skins' earlier page colours behind the caption buttons", () => {
    expect(skinChrome("classic-daylight")).toEqual({ color: "#fcfcfc", symbolColor: "#575757" });
    expect(skinChrome("classic-midnight")).toEqual({ color: "#121212", symbolColor: "#b5b5b5" });
    expect(skinIsLight("classic-daylight")).toBe(true);
    expect(skinIsLight("classic-midnight")).toBe(false);
  });

  it("paints Aurora's near-black ground behind the caption buttons", () => {
    expect(skinChrome("aurora")).toEqual({ color: "#0b0c0b", symbolColor: "#b4bab4" });
    expect(skinIsLight("aurora")).toBe(false);
  });
});
