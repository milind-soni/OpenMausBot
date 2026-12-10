// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ThemeFile } from "../../../shared/theme";

const values = new Map<string, string>();

beforeEach(() => {
  values.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.skin;
  document.documentElement.removeAttribute("style");
});

// The real skins set --code-color-scheme per skin; this stands in for them so paint() reads the worn skin's mode.
const skinModes = document.createElement("style");
skinModes.textContent = ':root[data-skin="daylight"] { --code-color-scheme: light; } :root[data-skin="midnight"] { --code-color-scheme: dark; }';
document.head.append(skinModes);

async function wear(theme: ThemeFile, skinChoice: string) {
  values.set("omb-skin", skinChoice);
  const runtime = await import("./runtime");
  runtime.wearTheme({ id: "repro", theme });
  return document.documentElement.dataset.skin;
}

const appColor = () => document.documentElement.style.getPropertyValue("--color-app");

const bothModes = { light: { canvas: "#ffffff", accent: "#d97757" }, dark: { canvas: "#121212", accent: "#d97757" } };

it("follows the person's Light or dark choice when the theme has both a light and a dark block", async () => {
  expect(await wear({ name: "Repro", skin: "system", ...bothModes }, "midnight")).toBe("midnight");
  expect(appColor()).toBe("#121212");
  expect(await wear({ name: "Repro", skin: "midnight", ...bothModes }, "daylight")).toBe("daylight");
  expect(appColor()).toBe("#ffffff");
  expect(await wear({ name: "Repro", canvas: "#121212", ...bothModes }, "daylight")).toBe("daylight");
  expect(appColor()).toBe("#ffffff");
});

it("still wears the theme's own skin when it has no block for the other mode", async () => {
  expect(await wear({ name: "Night", skin: "midnight", dark: bothModes.dark }, "daylight")).toBe("midnight");
  expect(await wear({ name: "Night", canvas: "#121212" }, "daylight")).toBe("midnight");
  expect(await wear({ name: "Plain", accent: "#d97757" }, "midnight")).toBe("midnight");
  expect(await wear({ name: "Spooky", skin: "halloween", ...bothModes }, "daylight")).toBe("halloween");
});

it("follows the system's light or dark change while a theme with both blocks is worn", async () => {
  let dark = true;
  const onChange = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({
    get matches() { return dark; },
    addEventListener: (_type: string, listener: () => void) => { onChange.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { onChange.delete(listener); },
  }));
  values.set("omb-theme", JSON.stringify({ id: "repro", theme: { name: "Repro", skin: "system", ...bothModes } }));
  const runtime = await import("./runtime");
  const skins = await import("../skins");
  runtime.startTheme();
  skins.applySkinChoice("system");
  expect(document.documentElement.dataset.skin).toBe("midnight");
  expect(appColor()).toBe("#121212");
  for (const [nowDark, skin, canvas] of [[false, "daylight", "#ffffff"], [true, "midnight", "#121212"]] as const) {
    dark = nowDark;
    for (const listener of onChange) listener();
    expect(document.documentElement.dataset.skin).toBe(skin);
    expect(appColor()).toBe(canvas);
  }
});

it("drops the interface tracking for a theme with its own font, and brings it back when the theme comes off", async () => {
  const root = document.documentElement;
  await wear({ name: "Serif", font: "Georgia, serif" }, "daylight");
  expect(root.style.getPropertyValue("--font-sans")).toBe("Georgia, serif");
  expect(root.style.getPropertyValue("--tracking-ui")).toBe("0");
  const runtime = await import("./runtime");
  runtime.wearTheme({ id: "plain", theme: { name: "Plain", accent: "#d97757" } });
  expect(root.style.getPropertyValue("--font-sans")).toBe("");
  expect(root.style.getPropertyValue("--tracking-ui")).toBe("");
});

it("tells the window's rail how the page looks, the skin and what the theme painted, and nothing once the theme comes off", async () => {
  const showLook = vi.fn();
  vi.stubGlobal("ogb", { rail: { showLook } });
  await wear({ name: "Serif", font: "Georgia, serif", colors: { frame: "#101418" } }, "daylight");
  expect(showLook).toHaveBeenLastCalledWith({ skin: "daylight", paint: { "--color-frame": "#101418", "--font-sans": "Georgia, serif", "--tracking-ui": "0" } });
  const runtime = await import("./runtime");
  runtime.wearTheme(null);
  expect(showLook).toHaveBeenLastCalledWith({ skin: "daylight", paint: {} });
});

it("wears another page's look in place of its own theme, dropping what that look no longer paints", async () => {
  const root = document.documentElement;
  await wear({ name: "Local", colors: { ink: "#3a2f22" } }, "daylight");
  const runtime = await import("./runtime");
  runtime.wearLook({ skin: "midnight", paint: { "--color-frame": "#101418" } });
  expect([root.dataset.skin, root.style.getPropertyValue("--color-frame"), root.style.getPropertyValue("--color-ink")]).toEqual(["midnight", "#101418", ""]);
  runtime.wearLook({ skin: "daylight", paint: {} });
  expect([root.dataset.skin, root.style.getPropertyValue("--color-frame")]).toEqual(["daylight", ""]);
});
