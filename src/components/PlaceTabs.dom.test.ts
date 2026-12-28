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
  await act(async () => { await refreshPlaces(); root!.render(createElement(PlacesRail)); });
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

it("folds to marks when the names don't fit and names each tab again in a wider bar", async () => {
  // happy-dom lays nothing out: say the row overflows.
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 900 });
  await mount();
  expect(tabs()!.getAttribute("data-place-tabs")).toBe("marks");
  expect(tab("home")!.querySelector("[data-place-tab-name]")).toBeNull();
  expect(tab("home")!.className).toContain("w-7");
  expect(tab("home")!.getAttribute("aria-label"), "still named for a screen reader").toBe("My Cloud: needs you, Cloud");
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  await act(async () => tell({ ...ROOM, width: 900 }));
  expect(tabs()!.getAttribute("data-place-tabs")).toBe("named");
  expect(host.querySelectorAll("[data-place-tab-name]")).toHaveLength(2);
});

it("keeps all compact tabs and the add button in place while the selected name changes", async () => {
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 900 });
  rail = { ...rail, places: [...TWO, place("team", "SupaMaus Team", { kind: "team" })] };
  await mount();
  const caption = host.querySelector("[data-place-tab-caption]")!;
  expect(caption.textContent).toBe("This computer");
  const add = host.querySelector("[data-rail-add]");
  const buttons = ["local", "home", "team"].map(id => tab(id)!);
  for (const [index, name] of [[1, "My Cloud"], [2, "SupaMaus Team"], [0, "This computer"]] as const) {
    workspaces.open.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => buttons[index]!.click());
    expect(caption.textContent).toBe(name);
    expect(host.querySelector("[data-rail-add]")).toBe(add);
    for (const button of buttons) {
      expect(button.className.split(" ")).toEqual(expect.arrayContaining(["w-7", "shrink-0"]));
      expect(button.querySelector("[data-place-tab-name]")).toBeNull();
    }
  }
  expect(workspaces.open.mock.calls).toEqual([["home"], ["team"], ["local"]]);
});

it("a place that can't be used is a quiet tab: offline, ended, its sign-in over or this app's access removed; its mark and name faded", async () => {
  rail = { ...rail, places: [TWO[0]!, place("off", "Studio", { offline: true }), place("old", "Old", { ended: true }), place("theirs", "Theirs", { signIn: true, email: "b@example.test", group: "b" }),
    place("vps", "Office", { kind: "server", reach: "access-removed" }), place("behind", "Behind", { kind: "server", reach: "needs-update" }), place("fine", "Fine")] };
  await mount();
  const quiet = (id: string) => tab(id)!.hasAttribute("data-place-tab-quiet");
  expect(["local", "off", "old", "theirs", "vps", "behind", "fine"].filter(quiet)).toEqual(["off", "old", "theirs", "vps"]);
  for (const id of ["off", "old", "theirs", "vps"]) {
    expect(tab(id)!.querySelector("[data-place-tab-name]")!.className, id).toContain("opacity-55");
    expect(tab(id)!.querySelector(".grayscale"), `${id}: its mark fades as the rail's tile does`).not.toBeNull();
  }
  expect(tab("off")!.querySelector("[data-rail-offline]")).not.toBeNull();
  expect(tab("old")!.querySelector("[data-rail-ended]")).not.toBeNull();
  expect(tab("fine")!.querySelector(".grayscale")).toBeNull();
  expect(tab("fine")!.querySelector("[data-place-tab-name]")!.className).not.toContain("opacity-55");
  expect(tab("off")!.title, "the tooltip still says which").toBe("Studio: offline");
  expect(tab("theirs")!.title).toContain("Sign in again");
});

it("a switch main started elsewhere (the menu bar's Server list) shows on its tab as a click does, until main is done", async () => {
  await mount();
  expect(tab("home")!.hasAttribute("aria-busy")).toBe(false);
  rail = { ...rail, switching: { id: "home" } };
  await act(async () => { await refreshPlaces(); });
  expect(tab("home")!.getAttribute("aria-busy")).toBe("true");
  expect(tab("home")!.querySelector("[data-place-tab-busy]"), "its spinner").not.toBeNull();
  expect(tab("home")!.className, "and it reads as chosen").toContain("bg-ink/[0.08]");
  expect(host.querySelector("[data-rail-veil]"), "the page beside stays in view: only a click on the rail covers it").toBeNull();
  rail = { places: rail.places, add: rail.add };
  await act(async () => { await refreshPlaces(); });
  expect(tab("home")!.hasAttribute("aria-busy")).toBe(false);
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

it("renders nothing without a tab bridge, even with a populated workspace list", async () => {
  Object.assign(window, { ogb: { workspaces } });
  await mount();
  expect(host.childElementCount).toBe(0);
  expect(expand).not.toHaveBeenCalled();
});

it("unmounts the switcher when the room disappears and restores tabs when it returns", async () => {
  await mount();
  await act(async () => tell(null));
  expect(tabs()).toBeNull();
  expect(host.childElementCount).toBe(0);
  await act(async () => tell(ROOM));
  expect(tabs()).not.toBeNull();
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

it("a switch moves no tab: each name keeps the room it takes in the chosen tab's weight, chosen or not", async () => {
  await mount();
  for (const id of ["local", "home"]) {
    const name = tab(id)!.querySelector("[data-place-tab-name]")!, twin = name.nextElementSibling!;
    expect([twin.getAttribute("aria-hidden"), twin.textContent], id).toEqual(["true", name.textContent]);
    expect(twin.className.split(" "), "as wide as the chosen tab's name, and unseen").toEqual(expect.arrayContaining(["invisible", "h-0", "font-medium", "col-start-1", "row-start-1"]));
    expect(name.className.split(" ")).toEqual(expect.arrayContaining(["col-start-1", "row-start-1"]));
  }
  expect(tab("home")!.getAttribute("aria-label"), "a screen reader hears the name once").toBe("My Cloud: needs you, Cloud");
});

it("a slow wake shows elapsed time and Back cancels the pending switch", async () => {
  workspaces.open.mockImplementationOnce(() => new Promise(() => {}));
  await mount();
  vi.useFakeTimers();
  try {
    await act(async () => tab("home")!.click());
    const back = () => host.querySelector<HTMLButtonElement>("[data-rail-back]");
    expect(back()).toBeNull();
    rail = { ...rail, switching: { id: "home", waking: true } };
    await act(async () => { await refreshPlaces(); vi.advanceTimersByTime(1000); });
    expect(host.querySelector("[data-rail-veil] [role=status]")?.textContent).toContain("Waking My Cloud");
    expect(back()?.textContent).toBe("Back to This computer");
    await act(async () => { vi.advanceTimersByTime(9000); });
    expect(host.querySelector("[data-rail-veil]")?.textContent).toContain("Taking a little longer than usual. 10s");
    await act(async () => back()!.click());
    expect(workspaces.open.mock.calls).toEqual([["home"], ["local"]]);
    expect(host.querySelector("[data-rail-veil]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("a late list from an earlier switch cannot put the busy mark back", async () => {
  await mount();
  let release!: (state: RailState) => void;
  workspaces.places.mockImplementationOnce(() => new Promise<RailState>(resolve => { release = resolve; }));
  const pending = refreshPlaces();
  const earlier: RailState = { ...rail, switching: { id: "home", waking: true } };
  rail = { ...rail, places: TWO.map<RailPlace>(place => ({ ...place, active: place.id === "home" ? true : undefined })) };
  await act(async () => { await refreshPlaces(); });
  await act(async () => { release(earlier); await pending; });
  expect(tab("home")!.getAttribute("aria-current")).toBe("page");
  expect(tab("home")!.getAttribute("aria-busy")).not.toBe("true");
});

it("moves the tabs only when Electron actually resizes the view, including on rapid reversals", async () => {
  let finish!: () => void;
  workspaces.open.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const resize = (height: number) => {
    vi.stubGlobal("innerHeight", height);
    window.dispatchEvent(new Event("resize"));
  };
  try {
    resize(ROOM.height);
    await mount();
    const nav = host.querySelector<HTMLElement>("[data-rail-tabs]")!;
    const mark = tab("home")!.querySelector("span[style]")!;
    await act(async () => tab("home")!.click());
    expect(nav.style.left).toBe("0px");
    expect(tab("home")!.contains(mark)).toBe(true);
    resize(800);
    expect(nav.style.left).toBe("80px");
    await act(async () => finish());
    expect(nav.style.left).toBe("80px");
    resize(ROOM.height);
    expect(nav.style.left).toBe("0px");
  } finally {
    vi.unstubAllGlobals();
  }
});
