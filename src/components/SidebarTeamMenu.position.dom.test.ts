// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamContextMenu } from "./SidebarTeamMenu";

let host: HTMLDivElement;
let root: Root;
const observers: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
const onClose = vi.fn();
const items = () => createElement("button", { type: "button", role: "menuitem" }, "Delete department");
const menu = () => document.body.querySelector('[role="menu"]');
const show = (value: { name: string; x: number; y: number } | null) => {
  flushSync(() => root.render(createElement(TeamContextMenu, { menu: value, onClose, children: items })));
};

beforeEach(() => {
  observers.length = 0;
  onClose.mockReset();
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn();
    disconnect = vi.fn();
    unobserve = vi.fn();
    constructor() { observers.push(this); }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("closes the mounted department menu and tears down its placement listeners", () => {
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  show({ name: "Home", x: 40, y: 760 });
  expect(menu()?.textContent).toContain("Delete department");
  expect(menu()?.getAttribute("aria-label")).toBe("Home");
  const resize = add.mock.calls.find(([name]) => name === "resize")?.[1];
  expect(resize).toEqual(expect.any(Function));
  expect(observers).toHaveLength(1);
  show(null);
  expect(menu()).toBeNull();
  expect(remove).toHaveBeenCalledWith("resize", resize);
  expect(observers[0]!.disconnect).toHaveBeenCalled();
});
