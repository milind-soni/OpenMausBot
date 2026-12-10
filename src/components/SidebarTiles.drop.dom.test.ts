// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setPinnedCircleOrder } from "@/lib/sidebar-preferences";
import { initialState, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => false,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

const { botRowProps } = await import("./Sidebar");
const { SidebarTileGrid, useTileUnpinDrop } = await import("./SidebarTiles");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW_TYPE = "application/x-openmausbot-sidebar-bot";
const TILE_TYPE = "application/x-openmausbot-pinned-circle";

const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-t`, name: id, title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...extra,
});
const dispatch = vi.fn();
let host: HTMLDivElement;
let root: Root;

function transfer(type: string, value: string) {
  const data = new Map([[type, value]]);
  return { effectAllowed: "all", dropEffect: "none", get types() { return [...data.keys()]; }, getData: (key: string) => data.get(key) ?? "", setData: () => {} };
}
function fire(target: Element, type: string, dataTransfer?: ReturnType<typeof transfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  if (dataTransfer) Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  act(() => { target.dispatchEvent(event); });
}

const main = bot("main", { chiefOfStaff: true });
const pins = [bot("pin0", { pinned: true }), bot("pin1", { pinned: true })];
function grid(pinned: Bot[], pinnable = true) {
  const bots = [main, ...pinned];
  const row = (candidate: Bot) => botRowProps({ ...initialState, bots, selectedId: "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu: vi.fn() });
  act(() => { root.render(createElement(SidebarTileGrid, { primary: main, pinned, row, dispatch, pinnable })); });
}
const tilesEl = () => document.querySelector("[data-sidebar-tiles]")!;
const tileEl = (id: string) => document.querySelector(`[data-sidebar-bot-row="${id}"]`)!;
const order = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-tile]")].map((tile) => tile.dataset.sidebarBotRow);

beforeEach(() => {
  dispatch.mockReset();
  document.documentElement.dataset.reducedMotion = "true";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  setPinnedCircleOrder([]);
  delete document.documentElement.dataset.reducedMotion;
});

describe("dragging a list row onto the tiles", () => {
  it("lights the grid, marks the tile it would land beside, and pins the bot there", () => {
    setPinnedCircleOrder(["pin0", "pin1"]);
    grid(pins);
    fire(tileEl("main"), "dragover", transfer(ROW_TYPE, ""));
    expect(tilesEl().hasAttribute("data-pin-drop")).toBe(true);
    expect(tileEl("main").className).toMatch(/\bshadow-\[(2px_0|0_2px)_var\(--color-accent\)\]/);
    expect(tileEl("pin0").className).not.toContain("shadow-[");
    fire(tileEl("main"), "drop", transfer(ROW_TYPE, "bea"));
    expect(tilesEl().hasAttribute("data-pin-drop")).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "bea", patch: { pinned: true } });
    grid([...pins, bot("bea", { pinned: true })]);
    expect(order()).toEqual(["main", "bea", "pin0", "pin1"]);
  });

  it("refuses a bot from another place, and a bot already on a tile", () => {
    grid(pins);
    fire(tileEl("pin0"), "drop", transfer(ROW_TYPE, "cloud:scout"));
    fire(tileEl("pin0"), "drop", transfer(ROW_TYPE, "pin1"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("takes no drop where pins cannot change", () => {
    grid(pins, false);
    fire(tileEl("pin0"), "dragover", transfer(ROW_TYPE, ""));
    fire(tileEl("pin0"), "drop", transfer(ROW_TYPE, "bea"));
    expect(tilesEl().hasAttribute("data-pin-drop")).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("drops the highlight when the drag is cancelled", () => {
    grid(pins);
    fire(tileEl("pin0"), "dragover", transfer(ROW_TYPE, ""));
    fire(window as unknown as Element, "dragend");
    expect(tilesEl().hasAttribute("data-pin-drop")).toBe(false);
    expect(tileEl("pin0").className).not.toContain("shadow-[");
  });
});

describe("dragging a tile onto the list", () => {
  function List({ enabled }: { enabled: boolean }) {
    const drop = useTileUnpinDrop(enabled, dispatch);
    return createElement("div", { "data-list": "", "data-unpin-drop": drop.over ? "" : undefined, ...drop.props });
  }
  const list = (enabled = true) => {
    act(() => { root.render(createElement(List, { enabled })); });
    return document.querySelector("[data-list]")!;
  };

  it("lights the list and unpins the tile dropped on it", () => {
    const target = list();
    fire(target, "dragover", transfer(TILE_TYPE, ""));
    expect(target.hasAttribute("data-unpin-drop")).toBe(true);
    fire(target, "drop", transfer(TILE_TYPE, "pin0"));
    expect(target.hasAttribute("data-unpin-drop")).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "pin0", patch: { pinned: false } });
  });

  it("ignores a list row dragged over it", () => {
    const target = list();
    fire(target, "dragover", transfer(ROW_TYPE, ""));
    fire(target, "drop", transfer(ROW_TYPE, "bea"));
    expect(target.hasAttribute("data-unpin-drop")).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("clears the highlight on a cancelled drag, and stays dark once it turns off", () => {
    let target = list();
    fire(target, "dragover", transfer(TILE_TYPE, ""));
    fire(window as unknown as Element, "dragend");
    expect(target.hasAttribute("data-unpin-drop")).toBe(false);
    fire(target, "dragover", transfer(TILE_TYPE, ""));
    list(false);
    target = list(true);
    expect(target.hasAttribute("data-unpin-drop")).toBe(false);
  });
});
