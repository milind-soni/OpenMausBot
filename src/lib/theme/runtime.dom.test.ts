// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ThemeFile } from "../../../shared/theme";

vi.mock("../relay-server", () => ({ serverFetch: vi.fn(async () => new Response(null, { status: 200 })) }));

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

it("puts the deployment theme under an explicit personal theme and returns to it on reset", async () => {
  const runtime = await import("./runtime");
  const { applyBrand, DEFAULT_BRAND } = await import("../brand");
  applyBrand({
    brand: {
      name: "Deployment",
      accent: "#ffcc00",
      theme: { name: "Deployment default", skin: "system", light: { canvas: "#ffffff", accent: "#654321" }, dark: { canvas: "#121212" } },
    },
    source: "file",
    file: "/fixture/brand.json",
  });
  values.set("omb-skin", "daylight");
  runtime.wearTheme(null);
  expect(appColor()).toBe("#ffffff");
  expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("#654321");
  expect(document.documentElement.dataset.theme).toBe("deployment");

  runtime.wearTheme({ id: "personal", theme: { name: "Personal", colors: { app: "#eeeeee", accent: "#123456" } } });
  expect(appColor()).toBe("#eeeeee");
  expect(document.documentElement.dataset.theme).toBe("personal");
  expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("#123456");

  runtime.resetLook();
  expect(appColor()).toBe("#ffffff");
  expect(document.documentElement.dataset.theme).toBe("deployment");
  applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
});

it("does not let a later brand accent paint over a personal theme", async () => {
  const runtime = await import("./runtime");
  const { applyBrand, DEFAULT_BRAND } = await import("../brand");
  runtime.startTheme();
  runtime.wearTheme({ id: "personal", theme: { name: "Personal", colors: { accent: "#123456" } } });
  applyBrand({ brand: { name: "Deployment", accent: "#ffcc00" }, source: "file", file: "/fixture/brand.json" });
  expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("#123456");
  expect(document.documentElement.dataset.theme).toBe("personal");
  applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
});

it("safe look removes both personal and deployment themes for the tab", async () => {
  values.set("omb-safe-look", "1");
  const runtime = await import("./runtime");
  const { applyBrand, DEFAULT_BRAND } = await import("../brand");
  applyBrand({ brand: { name: "Deployment", theme: { name: "Default", colors: { app: "#eeeeee" } } }, source: "file", file: "/fixture/brand.json" });
  runtime.wearTheme({ id: "personal", theme: { name: "Personal", colors: { app: "#dddddd" } } });
  expect(appColor()).toBe("");
  expect(document.documentElement.dataset.theme).toBeUndefined();
  applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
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
