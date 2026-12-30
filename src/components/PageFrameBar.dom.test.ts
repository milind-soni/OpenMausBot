// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TABS_ROOM_CSS } from "../../electron/chrome-rail.mjs";

const fixture = vi.hoisted(() => ({
  windowChrome: "mac-inset" as "mac-inset" | "win-caption" | "linux-csd" | "native",
  windowFrame: undefined as boolean | undefined,
  windowControlsLayout: undefined as WindowControlsLayout | undefined,
}));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children,
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: fixture.windowChrome, windowFrame: fixture.windowFrame, windowControlsLayout: fixture.windowControlsLayout }, ready: true }),
}));

const { PageFrame } = await import("./PageFrameBar");
const { refreshPlaces } = await import("@/lib/places");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const drawsFrame = vi.fn(async (_drawn?: boolean, _height?: number) => {}), tabs = vi.fn(async (_room: unknown) => {});
// Main's word to this page: the tabs stand in its top bar (two places or more) or not.
const placesSay = vi.hoisted(() => ({ tabs: true }));
const workspaces = { places: vi.fn(async () => ({ places: [], add: { cloud: false, link: false, address: false }, beside: true, ...(placesSay.tabs ? { tabs: true } : {}) })), onChanged: vi.fn(() => () => {}) };

async function mount() {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(PageFrame, null, createElement("main", { "data-own-page": "" }, "Opening My Cloud…"))); });
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
}
const bar = () => host.querySelector<HTMLElement>("[data-page-frame-bar]");

beforeEach(() => {
  fixture.windowChrome = "mac-inset"; fixture.windowFrame = undefined; fixture.windowControlsLayout = undefined; placesSay.tabs = true;
  Object.assign(window, { ogb: { rail: { drawsFrame, tabs }, workspaces } });
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

it("a page of this app's that isn't the app keeps the frame's top bar: it tells main it draws the frame, and where the tabs go", async () => {
  await mount();
  expect(host.querySelector("[data-own-page]")?.textContent, "the page itself, under the bar").toBe("Opening My Cloud…");
  expect(drawsFrame, "the app's bar's height, so the traffic lights stay where they were").toHaveBeenCalledWith(true, 40);
  expect(tabs, "the room, as the app's bar tells it").toHaveBeenLastCalledWith({ x: expect.any(Number), width: expect.any(Number), height: expect.any(Number) });
  const room = bar()!.querySelector<HTMLElement>("[data-frame-tabs-room]")!;
  expect(room.className.split(" ")).toEqual(expect.arrayContaining(["h-10", "flex-1"]));
  expect(room.parentElement!.className, "after the traffic lights, as in the app's bar").toContain("pl-20");
  expect(bar()!.className.split(" ")).toEqual(expect.arrayContaining(["fixed", "top-0", "h-10", "bg-frame"]));
});

it("keeps tabs at the top when one framed page replaces another", async () => {
  await mount();
  tabs.mockClear();
  await act(async () => root!.render(createElement(PageFrame, { key: "next", children: "Next" })));
  expect(bar()).not.toBeNull();
  expect(tabs).toHaveBeenCalled();
  expect(tabs).not.toHaveBeenCalledWith(null);
  await act(async () => root!.unmount());
  root = null;
  expect(tabs).toHaveBeenLastCalledWith(null);
});

it("the bar drags the window and its room for the tabs is left out of the drag, by the rule the app's bar uses", async () => {
  await mount();
  expect(bar()!.hasAttribute("data-window-drag")).toBe(true);
  expect(bar()!.querySelector("[data-window-drag] [data-frame-tabs-room]")).not.toBeNull();
  expect(TABS_ROOM_CSS, "main's rule for every document beside the rail").toContain("[data-window-drag] [data-frame-tabs-room]");
  const styles = readFileSync(join(import.meta.dirname, "../styles.css"), "utf8");
  expect(styles).toMatch(/\[data-window-drag\] \[data-frame-tabs-room\] \{\s*-webkit-app-region: no-drag;/);
});

it("with one place there are no tabs: the room is a hairline, as in the app's bar, so the whole bar drags the window", async () => {
  placesSay.tabs = false;
  await refreshPlaces();
  await mount();
  const room = bar()!.querySelector<HTMLElement>("[data-frame-tabs-room]")!;
  expect(room.className.split(" ")).toContain("w-px");
  expect(room.className.split(" ")).not.toContain("flex-1");
});

it("Windows: no room is kept for the traffic lights", async () => {
  fixture.windowChrome = "win-caption";
  await mount();
  expect(bar()!.querySelector("[data-frame-tabs-room]")!.parentElement!.className).toContain("pl-2");
  expect(drawsFrame).toHaveBeenCalledWith(true, 40);
});

it("Windows: the page has the window's own buttons, and only there", async () => {
  const windowControls = { state: vi.fn(async () => ({ maximized: false })), onMaximizedChanged: vi.fn(() => () => {}), minimize: vi.fn(async () => {}), toggleMaximize: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  Object.assign(window, { ogb: { rail: { drawsFrame, tabs }, workspaces, windowControls } });
  await mount();
  expect(host.querySelector('[aria-label="Close"]'), "macOS has its traffic lights").toBeNull();
  await act(async () => root?.unmount());
  fixture.windowChrome = "win-caption";
  await mount();
  for (const [label, control] of [["Minimize", "minimize"], ["Maximize", "toggleMaximize"], ["Close", "close"]] as const) {
    await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    expect(windowControls[control], label).toHaveBeenCalledOnce();
  }
});

it("Linux CSD: renders a pointer-events-none top drag strip before the page and libadwaita caption buttons after it without blocking top controls", async () => {
  fixture.windowChrome = "linux-csd";
  fixture.windowControlsLayout = { left: ["close", "minimize", "maximize"], right: [] };
  Object.assign(window, {
    ogb: {
      rail: { drawsFrame, tabs },
      workspaces,
      windowControls: {
        minimize: vi.fn(async () => true),
        toggleMaximize: vi.fn(async () => true),
        close: vi.fn(async () => true),
        state: vi.fn(async () => ({ maximized: false, focused: true })),
        onMaximizedChanged: vi.fn(() => () => {}),
        onFocusedChanged: vi.fn(() => () => {}),
      },
    },
  });
  await mount();
  expect(bar(), "no extra opaque WindowFrameBar/PageFrameBar on Linux CSD").toBeNull();
  const dragBar = host.querySelector<HTMLElement>("[data-linux-csd-drag-bar]")!;
  const page = host.querySelector<HTMLElement>("[data-own-page]")!;
  expect(dragBar).not.toBeNull();
  expect(dragBar.hasAttribute("data-window-drag")).toBe(true);
  expect(dragBar.className).toContain("pointer-events-none");
  expect(dragBar.className).toContain("h-[60px]");
  expect(dragBar.className).not.toContain("bg-frame");
  expect(dragBar.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING, "drag strip precedes page content in DOM order").toBeTruthy();
  const leftGroup = host.querySelector<HTMLElement>('[data-window-caption-group="left"]')!;
  expect(leftGroup).not.toBeNull();
  expect(page.compareDocumentPosition(leftGroup) & Node.DOCUMENT_POSITION_FOLLOWING, "caption buttons follow page content so they stay clickable").toBeTruthy();
  expect([...leftGroup.querySelectorAll("button")].map((b) => b.getAttribute("data-window-control"))).toEqual(["close", "minimize", "maximize"]);
  expect(drawsFrame).not.toHaveBeenCalled();
});

it("with the frame turned off there is no bar, and main hears the page draws none", async () => {
  fixture.windowFrame = false;
  await mount();
  expect(bar()).toBeNull();
  expect(drawsFrame).toHaveBeenCalledWith(false, 40);
  expect(tabs, "no room for the tabs: they stand at the window's edge").toHaveBeenLastCalledWith(null);
  expect(host.querySelector("[data-own-page]")).not.toBeNull();
});

it("nothing on an older app, which has no tabs, in a window with a title bar of its own, or in a browser", async () => {
  Object.assign(window, { ogb: { rail: { drawsFrame } } });
  await mount();
  expect(bar()).toBeNull();
  expect(drawsFrame, "an older app keeps the window as that release made it").not.toHaveBeenCalled();
  await act(async () => root?.unmount());
  Object.assign(window, { ogb: { rail: { drawsFrame, tabs } } });
  fixture.windowChrome = "native";
  await mount();
  expect(bar()).toBeNull();
  expect(drawsFrame).not.toHaveBeenCalled();
  await act(async () => root?.unmount());
  delete (window as { ogb?: unknown }).ogb;
  await mount();
  expect(bar()).toBeNull();
  expect(host.querySelector("[data-own-page]")).not.toBeNull();
});

it("every page that stands in for the app in the window is under the bar: waking, pairing, signing in, a team left", () => {
  const source = readFileSync(join(import.meta.dirname, "../main.tsx"), "utf8");
  const roots = source.slice(source.indexOf("async function chooseRoot"), source.indexOf("document.title = productName()"));
  const returned = [...roots.matchAll(/\breturn (.+)$/gm)].map((match) => match[1]!);
  const own = returned.filter((line) => /HomeScreen|PairPage|BrowserSignInPage|TeamLeftPage|SignedOutAtHome/.test(line));
  expect(own.length).toBeGreaterThanOrEqual(6);
  expect(own.filter((line) => !line.startsWith("framed(")), "a page of this app's own without the bar").toEqual([]);
  expect(returned.filter((line) => /<App|DesktopViewer|LocalAppWindow/.test(line)).some((line) => line.includes("framed(")), "the app draws its own bar; the other windows have none").toBe(false);
});
