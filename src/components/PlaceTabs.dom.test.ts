// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TabsRoom } from "../../electron/chrome-rail.mjs";
import type { RailPlace, RailState } from "../../electron/cloud-rail.mjs";
import { setLocale } from "@/lib/i18n";
import { refreshPlaces } from "@/lib/places";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./cloud-buy/CloudMascotScene", () => ({ CloudMascotScene: () => null }));
const { PlacesRail } = await import("./PlacesRail");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const place = (id: string, name: string, extra: Partial<RailPlace> = {}): RailPlace => ({ id, name, color: null, kind: "cloud", opens: true, ...extra });
const TWO: RailPlace[] = [place("local", "", { kind: "computer", active: true, paint: { swatch: null } }), place("home", "My Cloud", { color: "purple", attention: true, paint: { swatch: "violet" } })];
const ROOM: TabsRoom = { x: 80, width: 600, height: 40 };

let host: HTMLDivElement, root: Root | null = null;
let rail: RailState, tell: (room: TabsRoom | null) => void = () => {};
const workspaces = { state: vi.fn(async () => ({ local: true, name: "This computer" })), menu: vi.fn(async () => {}), places: vi.fn(async () => rail),
  open: vi.fn(async () => {}), onChanged: vi.fn(() => () => {}) };
const expand = vi.fn(async () => {});

async function mount() {
  root = createRoot(host);
  await act(async () => { await refreshPlaces(); root!.render(createElement(PlacesRail, { chrome: true })); });
  await act(async () => { await Promise.resolve(); });
}
const tabs = () => host.querySelector<HTMLElement>("[data-place-tabs]");
const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-place-tab="${id}"]`);

beforeEach(() => {
  setLocale("en");
  rail = { places: TWO, add: { cloud: true, link: true, address: false } };
  tell = () => {};
  Object.assign(window, { ogb: { workspaces, rail: { expand, onSkin: () => () => {}, onTabs: (callback: typeof tell) => { tell = callback; callback(ROOM); return () => {}; } } } });
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host.remove(); document.body.innerHTML = "";
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
});

it("two places or more: tabs in the top bar, each its mark and name, the place on screen the filled one, then ＋; no tiles and no foot", async () => {
  await mount();
  const nav = host.querySelector<HTMLElement>("[data-rail-tabs]")!;
  expect([nav.style.height, nav.style.width], "the room main gave it").toEqual(["40px", "600px"]);
  expect(tabs()!.getAttribute("data-place-tabs")).toBe("named");
  expect([...host.querySelectorAll("[data-place-tab]")].map((node) => node.querySelector("[data-place-tab-name]")?.textContent)).toEqual(["This computer", "My Cloud"]);
  expect(tab("local")!.getAttribute("aria-current")).toBe("page");
  expect(tab("local")!.className).toContain("bg-ink/[0.08]");
  expect(tab("home")!.hasAttribute("aria-current")).toBe(false);
  expect(tab("home")!.getAttribute("aria-label")).toBe("My Cloud: needs you, Cloud");
  expect(tab("home")!.querySelector("[data-place-tab-dot]")!.className, "it needs the person: a dot on its mark").toContain("bg-danger");
  expect(tab("home")!.querySelector("span[style]")!.getAttribute("style"), "its mark in its colour").toContain("var(--identity-purple)");
  expect(host.querySelector("[data-rail-add]")?.getAttribute("aria-label")).toBe("Add a Cloud or your own server");
  expect(host.querySelector("[data-rail-place]")).toBeNull();
  expect(host.querySelector("[data-rail-foot]")).toBeNull();
});

it("one place: no tabs, so the top bar stays plain", async () => {
  rail = { ...rail, places: [TWO[0]!] };
  await mount();
  expect(tabs()).toBeNull();
  expect(host.querySelector("[data-rail-add]")).toBeNull();
});

it("a click on a tab switches to that place through main, and a right-click opens its menu under the tab", async () => {
  workspaces.open.mockImplementationOnce(() => new Promise(() => {}));
  await mount();
  await act(async () => { tab("home")!.click(); await Promise.resolve(); });
  expect(workspaces.open).toHaveBeenCalledWith("home");
  expect(tab("home")!.getAttribute("aria-busy"), "busy until main is done").toBe("true");
  await act(async () => { tab("local")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
  const menu = host.querySelector<HTMLElement>('[data-rail-menu="local"]')!;
  expect(menu.className.split(" ")).toContain("fixed");
  expect(menu.style.top, "just under the bar").toBe("44px");
  expect(expand, "the view covers the window while the menu is open").toHaveBeenLastCalledWith(true);
});

it("folds to marks alone when the names don't fit the bar, and names them again in a wider one", async () => {
  // happy-dom lays nothing out: say the row overflows.
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 900 });
  await mount();
  expect(tabs()!.getAttribute("data-place-tabs")).toBe("marks");
  expect(host.querySelector("[data-place-tab-name]")).toBeNull();
  expect(tab("home")!.className).toContain("w-7");
  expect(tab("home")!.getAttribute("aria-label"), "still named for a screen reader").toBe("My Cloud: needs you, Cloud");
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  await act(async () => tell({ ...ROOM, width: 900 }));
  expect(tabs()!.getAttribute("data-place-tabs")).toBe("named");
  expect(host.querySelectorAll("[data-place-tab-name]")).toHaveLength(2);
});

it("past eight, ⋯ at the tabs' end opens the searchable list under it", async () => {
  rail = { ...rail, places: [...TWO, ...Array.from({ length: 8 }, (_, at) => place(`c${at}`, `Client ${at}`))] };
  await mount();
  expect(host.querySelectorAll("[data-place-tab]")).toHaveLength(8);
  const more = host.querySelector<HTMLButtonElement>("[data-rail-more-button]")!;
  expect(more.nextElementSibling?.hasAttribute("data-rail-add") ?? false, "then ＋").toBe(true);
  await act(async () => { more.click(); });
  expect(host.querySelector("[data-rail-more]")!.className).toContain("top-full");
});

it("back at the window's edge once main says there is no room in the bar", async () => {
  await mount();
  await act(async () => tell(null));
  expect(tabs()).toBeNull();
  expect(host.querySelector("[data-rail-place]")).not.toBeNull();
});

it("zoomed out, the strip still reads as the strip: the tabs stay at its left, not where they sit over a covered window", async () => {
  const inner = Object.getOwnPropertyDescriptor(window, "innerHeight");
  // At 80%, the rail's 40-point view is 50 CSS pixels tall, and its page puts 1.25 back on its root.
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 50 });
  document.documentElement.style.zoom = "1.25";
  try {
    await mount();
    expect(host.querySelector<HTMLElement>("[data-rail-tabs]")!.style.left).toBe("0px");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(host.querySelector<HTMLElement>("[data-rail-tabs]")!.style.left, "covering the window: where the room is").toBe("80px");
  } finally {
    document.documentElement.style.zoom = "";
    if (inner) Object.defineProperty(window, "innerHeight", inner);
  }
});
