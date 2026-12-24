// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const wearLook = vi.fn();
const loadTheme = vi.fn(async () => {});

vi.mock("@/lib/theme/runtime", () => ({ wearLook, loadTheme }));
vi.mock("@/lib/language-preference", () => ({
  effectiveLanguage: (choice: string) => choice,
  useLanguageChoice: () => "en",
  usePageLanguage: () => {},
}));
vi.mock("./AccountMenu", () => ({ AccountsSheet: () => null, useAccountsSheet: () => ({ open: false, close: () => {} }) }));
vi.mock("./DesktopCapabilities", () => ({ DesktopCapabilitiesProvider: () => null }));
vi.mock("./PlacesRail", () => ({ PlacesRail: () => null }));

const { ChromeRail } = await import("./ChromeRail");

type Look = { skin: string; paint: Record<string, string> };
let onLook: ((look: Look) => void) | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  onLook = null;
  (window as { ogb?: unknown }).ogb = { rail: { onLook: (cb: (look: Look) => void) => { onLook = cb; return () => {}; } } };
});

afterEach(() => { delete (window as { ogb?: unknown }).ogb; document.body.innerHTML = ""; });

it("wears the look of the page beside it, theme and all, and never asks this computer for a theme of its own", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(ChromeRail)); });
  const cloud = { skin: "midnight", paint: { "--color-frame": "#101418" } };
  await act(async () => { onLook?.(cloud); });
  expect(wearLook).toHaveBeenCalledWith(cloud);
  expect(loadTheme, "this computer's theme would show beside a Cloud that wears another").not.toHaveBeenCalled();
  root.unmount();
});
