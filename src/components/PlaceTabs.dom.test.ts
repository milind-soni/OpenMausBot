// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RailPlace } from "@/lib/places";
import { PlaceTabs } from "./PlaceTabs";

const place = (id: string, over: Partial<RailPlace> = {}): RailPlace => ({ id, name: id, color: null, kind: "cloud", opens: true, ...over });
const PLACES = [place("local", { kind: "computer", name: "This computer", active: true }), place("mine", { name: "My Cloud", attention: true }), place("team", { kind: "team", name: "Acme" }),
  place("mini", { kind: "server", name: "Mac mini", renames: true }), place("lab", { kind: "server", name: "Lab", opens: false, offline: true })];

let menus = false;
const rename = vi.fn(async () => ({ outcome: "saved" })), onOpen = vi.fn(), onAdd = vi.fn(), onMenu = vi.fn();
let host: HTMLDivElement, root: Root;
const render = (places = PLACES, add = true, pending: string | null = null) => act(async () => {
  root.render(createElement(PlaceTabs, { places, pending, label: "Where your bots live", add: add ? { label: "Add a place", open: onAdd } : null, acts: (entry) => entry.opens, menus: () => menus,
    divides: () => false, tabLabel: (entry) => entry.name, tabTitle: (entry) => entry.name, onOpen, onMenu: (entry) => () => onMenu(entry.id) }));
});
const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-place-tab="${id}"]`)!;
const type = async (input: HTMLInputElement, value: string, key: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    if (key === "Enter") input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { ogb: unknown }).ogb = { workspaces: { rename, places: async () => ({ places: [], add: {} }), onChanged: () => () => {} } };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); delete (window as unknown as { ogb?: unknown }).ogb; });

describe("PlaceTabs", () => {
  it("names each place in the rail's order, then ＋, with the one on screen on a card", async () => {
    await render();
    expect([...host.querySelectorAll("[data-place-tabs] button")].map((node) => node.getAttribute("aria-label") ?? "+")).toEqual(["This computer", "My Cloud", "Acme", "Mac mini", "Lab", "Add a place"]);
    expect(tab("local").textContent, "with room, every place spells its name").toContain("Local cloud");
    expect(tab("mine").textContent).toContain("My Cloud");
    expect(tab("local").getAttribute("aria-current")).toBe("page");
    expect(tab("local").className, "a soft fill, no ring").toContain("bg-ink/[0.09]");
    expect(tab("local").className).not.toContain("shadow-");
    expect(tab("mine").className, "the rest are bare").not.toContain("bg-ink/[0.09]");
    expect(tab("mine").hasAttribute("aria-current")).toBe(false);
    expect(tab("mine").querySelector("[data-place-tab-dot]"), "its mark follows its name").not.toBeNull();
  });

  it("has no Team tab without a team's place, no ＋ when nothing can be added, and spins on the place being opened", async () => {
    await render(PLACES.filter((entry) => entry.kind !== "team"), false, "mine");
    expect(host.querySelector('[data-place-tab="team"]')).toBeNull();
    expect(host.querySelector("[data-rail-add]")).toBeNull();
    expect(tab("mine").querySelector("[data-place-tab-busy]")).not.toBeNull();
  });

  it("hands a click, a right-click and ＋ to the rail, and never opens a place that can't open", async () => {
    await render();
    await act(async () => tab("mine").click());
    await act(async () => tab("lab").click());
    expect(onOpen.mock.calls.map(([entry]) => entry.id)).toEqual(["mine"]);
    await act(async () => tab("team").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(onMenu).toHaveBeenCalledWith("team");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-rail-add]")!.click());
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("renames only a place main says can be renamed: Enter saves, Escape cancels", async () => {
    await render();
    await act(async () => tab("mine").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(host.querySelector("[data-place-tab-rename]")).toBeNull();

    await act(async () => tab("mini").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await type(host.querySelector<HTMLInputElement>("[data-place-tab-rename] input")!, "Studio", "Escape");
    expect(rename).not.toHaveBeenCalled();
    expect(tab("mini").getAttribute("aria-label")).toBe("Mac mini");

    await act(async () => tab("mini").dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })));
    await type(host.querySelector<HTMLInputElement>("[data-place-tab-rename] input")!, " Studio ", "Enter");
    expect(rename).toHaveBeenCalledWith("mini", "Studio");
    expect(host.querySelector("[data-place-tab-rename]")).toBeNull();
  });

  it("folds to the open place's name, then to marks alone, while the row overflows; a click on the open place opens its menu", async () => {
    menus = true;
    try {
      await render();
      expect(tab("local").getAttribute("aria-haspopup")).toBe("menu");
      expect(tab("local").querySelector(".lucide-chevron-down")).not.toBeNull();
      onOpen.mockClear();
      await act(async () => { tab("local").click(); });
      expect(onMenu).toHaveBeenCalledWith("local");
      expect(onOpen).not.toHaveBeenCalled();
      expect(tab("mine").hasAttribute("aria-haspopup"), "only the place on screen").toBe(false);
    } finally { menus = false; }
    // jsdom lays nothing out: say the row overflows until it shows marks alone.
    Object.defineProperty(HTMLDivElement.prototype, "scrollWidth", { configurable: true, get: () => 500 });
    try {
      await render();
      expect(host.querySelector("[data-place-tabs]")!.getAttribute("data-place-detail")).toBe("0");
      expect(host.querySelector("[data-place-tab-name]"), "marks alone").toBeNull();
      expect(host.querySelector("[data-place-tabs]")!.className).toContain("bg-ink/[0.06]");
    } finally { delete (HTMLDivElement.prototype as unknown as { scrollWidth?: number }).scrollWidth; }
  });
});
