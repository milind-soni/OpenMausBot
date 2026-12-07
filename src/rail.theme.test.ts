// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const wearSkin = vi.fn();
const applySkinChoice = vi.fn();
const loadTheme = vi.fn(async () => {});
const startTheme = vi.fn();

// The window's own rail wears the look of the page beside it (ChromeRail), which may be a Cloud's.
vi.mock("./lib/theme/runtime", () => ({ loadTheme, startTheme }));
vi.mock("./lib/skins", () => ({ wearSkin, applySkinChoice, readSkin: () => "atelier" }));
vi.mock("./lib/fonts", () => ({ applyFont: vi.fn(), readFont: () => null }));
vi.mock("./lib/new-look", () => ({ settleInterfaceMode: vi.fn() }));
vi.mock("./lib/language-preference", () => ({ loadPageLanguage: vi.fn(async () => {}) }));
vi.mock("./lib/brand", () => ({ bootstrapBrand: vi.fn(async () => {}) }));
vi.mock("./components/ChromeRail", () => ({ ChromeRail: () => null }));
vi.mock("./components/PageBoundary", () => ({ PageBoundary: () => null }));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

afterEach(() => {
  delete (window as { ogb?: unknown }).ogb;
  document.body.innerHTML = "";
});

it("starts in this app's skin until the page beside says its look, and never wears this computer's theme", async () => {
  (window as { ogb?: unknown }).ogb = { rail: { expand: true } };
  document.body.innerHTML = '<div id="root"></div>';
  await import("./rail");
  expect(wearSkin).toHaveBeenCalledWith("atelier");
  expect(applySkinChoice, "the skin is worn, not chosen: no following the system against the page beside").not.toHaveBeenCalled();
  expect(startTheme, "this computer's remembered theme would show beside a Cloud that wears another").not.toHaveBeenCalled();
  expect(loadTheme).not.toHaveBeenCalled();
  expect(document.documentElement.style.background, "the page beside paints under the rail").toBe("transparent");
});
