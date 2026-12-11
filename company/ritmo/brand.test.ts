// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { brandSchema, loadBrand } from "../../server/brand.ts";
import { parseThemeFile } from "../../shared/theme-tokens.ts";
import { contrast, parseHex } from "../../src/lib/theme/palette.ts";

vi.mock("../../src/lib/relay-server", () => ({ serverFetch: vi.fn(async () => new Response(null, { status: 200 })) }));

const file = fileURLToPath(new URL("brand.json", import.meta.url));
const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
const brand = brandSchema.parse(raw);
const theme = brand.theme!;
const values = new Map<string, string>();

beforeEach(() => {
  values.clear();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  vi.stubGlobal("localStorage", store);
  vi.stubGlobal("sessionStorage", store);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.theme;
  document.documentElement.removeAttribute("style");
});

const skinModes = document.createElement("style");
skinModes.textContent = ':root[data-skin="daylight"] { --code-color-scheme: light; } :root[data-skin="midnight"] { --code-color-scheme: dark; }';
document.head.append(skinModes);

const appColor = () => document.documentElement.style.getPropertyValue("--color-app");

async function paintDeployment() {
  const { applyBrand } = await import("../../src/lib/brand.ts");
  const runtime = await import("../../src/lib/theme/runtime.ts");
  applyBrand({ brand, source: "file", file });
  runtime.wearTheme(null);
  return runtime;
}

describe("Ritmo deployment configuration", () => {
  it("passes both generic ThemeFile validators and the licensed brand loader", () => {
    expect(parseThemeFile(theme)).toEqual(theme);
    expect(loadBrand({ file, isEntitled: (feature) => feature === "whitelabel" })).toEqual({
      brand,
      source: "file",
      file,
    });
    expect(theme.skin).toBe("system");
    expect(theme.font).toBeUndefined();
    expect(theme.css).toBeUndefined();
    expect(brand.logo).toBeUndefined();
    expect(brand.favicon).toBeUndefined();
  });

  it("uses the accessible Ritmo accents and leaves semantic roles inherited", () => {
    for (const mode of ["light", "dark"] as const) {
      const colors = theme[mode]!.colors!;
      expect(colors.accent).toBe("#FC532E");
      expect(colors["accent-ink"]).toBe("#131313");
      expect(colors.success).toBeUndefined();
      expect(colors.danger).toBeUndefined();
      expect(colors.warning).toBeUndefined();
    }
    expect(theme.light!.colors!["accent-text"]).toBe("#B83818");
    expect(theme.light!.colors!.focus).toBe("#B83818");
    expect(theme.dark!.colors!["accent-text"]).toBe("#FF8A73");
    expect(theme.dark!.colors!.focus).toBe("#FF8A73");
  });

  it("meets text, focus, hairline, and surface contrast targets in both modes", () => {
    const surfaces = ["app", "panel", "frame", "raised", "raised-hover", "card", "inset", "control", "composer", "menu"] as const;
    for (const mode of ["light", "dark"] as const) {
      const colors = theme[mode]!.colors!;
      for (const surface of surfaces) {
        for (const ink of ["ink", "ink-secondary", "ink-tertiary"] as const) {
          expect(contrast(parseHex(colors[ink]!), parseHex(colors[surface]!)), `${mode}: ${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(parseHex(colors["accent-text"]!), parseHex(colors[surface]!)), `${mode}: accent text on ${surface}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(parseHex(colors.focus!), parseHex(colors[surface]!)), `${mode}: focus on ${surface}`).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(parseHex(colors["accent-ink"]!), parseHex(colors.accent!))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(parseHex(colors["bubble-user-ink"]!), parseHex(colors["bubble-user"]!))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(parseHex(colors.accent!), parseHex(colors.app!))).toBeGreaterThanOrEqual(3);
      expect(contrast(parseHex(colors.hairline!), parseHex(colors.app!)), `${mode}: hairline on app`).toBeGreaterThanOrEqual(1.5);
      expect(contrast(parseHex(colors.card!), parseHex(colors.app!)), `${mode}: card on app`).toBeGreaterThanOrEqual(1.04);
      expect(contrast(parseHex(colors.panel!), parseHex(colors.app!)), `${mode}: panel on app`).toBeGreaterThanOrEqual(1.03);
    }
  });
});

describe("Ritmo deployment precedence and recovery", () => {
  it("loads by default, yields to a personal theme, and returns on reset", async () => {
    values.set("omb-skin", "daylight");
    const runtime = await paintDeployment();
    expect(appColor()).toBe("#FFFFFF");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("#FC532E");
    expect(document.documentElement.dataset.theme).toBe("deployment");

    runtime.wearTheme({ id: "personal", theme: { name: "Personal", colors: { app: "#eeeeee", accent: "#123456" } } });
    expect(appColor()).toBe("#eeeeee");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("#123456");
    expect(document.documentElement.dataset.theme).toBe("personal");

    runtime.resetLook();
    expect(appColor()).toBe("#FFFFFF");
    expect(document.documentElement.dataset.theme).toBe("deployment");
  });

  it("loads the dark deployment variant", async () => {
    values.set("omb-skin", "midnight");
    await paintDeployment();
    expect(appColor()).toBe("#131313");
    expect(document.documentElement.style.getPropertyValue("--color-panel")).toBe("#1F1F1F");
    expect(document.documentElement.dataset.skin).toBe("midnight");
  });

  it("safe look retains the built-in recovery skin", async () => {
    values.set("omb-skin", "daylight");
    values.set("omb-safe-look", "1");
    const runtime = await paintDeployment();
    expect(appColor()).toBe("");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.dataset.skin).toBe("daylight");
    runtime.resetLook();
    expect(appColor()).toBe("");
    expect(document.documentElement.dataset.skin).toBe("daylight");
  });
});
