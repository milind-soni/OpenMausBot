import { readFileSync } from "node:fs";
import { join } from "node:path";
// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdaterState } from "@/types/ogb";

type Place = { local: boolean; name: string; origin?: string; color?: string; home?: boolean; role?: string; localPath?: string };
const fixture = vi.hoisted(() => ({
  windowChrome: "mac-inset" as "mac-inset" | "win-caption" | "linux-csd" | "native",
  windowFrame: undefined as boolean | undefined,
  windowControlsLayout: undefined as WindowControlsLayout | undefined,
  rail: { available: true, hidden: false } as { available: boolean; hidden: boolean } | null,
  update: null as UpdaterState | null,
  dispatch: vi.fn(),
  config: {} as { team?: { name: string } },
  look: null as { color: string | null } | null,
  frameDrawn: vi.fn(),
  notifications: [] as Array<{ read: boolean }>,
  notificationsOpen: false,
  tabs: false,
  tabsRoom: vi.fn(),
}));
vi.mock("@/lib/chrome-rail", () => ({ useChromeRail: () => fixture.rail, setChromeRailHidden: () => {}, sayFrameDrawn: fixture.frameDrawn,
  railTabsSupported: () => fixture.tabs, useTabsRoom: (on: boolean) => { fixture.tabsRoom(on); return { current: null }; } }));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => fixture.update }));
vi.mock("@/lib/place-look", () => ({ usePlaceLook: () => fixture.look }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: fixture.config, notifications: fixture.notifications, notificationsOpen: fixture.notificationsOpen }, dispatch: fixture.dispatch }) }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: fixture.windowChrome, windowFrame: fixture.windowFrame, windowControlsLayout: fixture.windowControlsLayout }, ready: true }),
}));

import { setLocale } from "@/lib/i18n";
import { refreshPlaces } from "@/lib/places";
import { setAdvancedMode } from "@/lib/interface-mode";
import { tilesClearCorner } from "./SidebarTiles";
import { NotificationRail } from "./NotificationsPanel";
import { UpdateIndicator } from "./UpdateIndicator";
import { PageBoundary } from "./PageBoundary";
import { WindowFrameBar } from "./WindowFrameBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
let place: Place | null;
beforeEach(() => {
  setLocale("en");
  setAdvancedMode(true);
  host = document.createElement("div");
  document.body.append(host);
  fixture.windowChrome = "mac-inset";
  fixture.windowFrame = undefined;
  fixture.windowControlsLayout = undefined;
  fixture.rail = { available: true, hidden: false };
  fixture.update = null;
  fixture.config = {};
  fixture.look = null;
  fixture.dispatch.mockClear();
  fixture.frameDrawn.mockClear();
  fixture.notifications = [];
  fixture.notificationsOpen = false;
  fixture.tabs = false;
  fixture.tabsRoom.mockClear();
  place = { local: false, name: "My Cloud", origin: "https://cloud.example", color: "blue" };
  Object.assign(window, { ogb: { workspaces: { state: async () => place, onChanged: () => () => {}, menu: async () => {} } } });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; });

async function mount(element: ReturnType<typeof createElement>) {
  root = createRoot(host);
  await act(async () => root!.render(element));
  await act(async () => { await Promise.resolve(); });
}
const bar = () => host.querySelector<HTMLElement>("[data-window-frame-bar]");
const middle = () => host.querySelector<HTMLElement>("[data-window-place]");

describe("the window frame's top bar", () => {
  it("is drawn on macOS, as thin as the traffic lights allow, and drags the window; its first button starts after the lights", async () => {
    await mount(createElement(WindowFrameBar));
    const classes = bar()!.className.split(" ");
    expect(classes, "an older app's 28px bar: it has no tabs").toEqual(expect.arrayContaining(["h-7", "bg-frame", "grid"]));
    expect(bar()!.hasAttribute("data-window-drag"), "the drag region every header marks (window-drag-regions.test.ts)").toBe(true);
    expect(host.querySelector("[data-frame-bar-start]")!.className).toContain("pl-20");
    const buttons = [...bar()!.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(buttons, "the rail's button, then Back and Forward and the app's settings; no update while there is none").toEqual(["Hide your computers", "Back", "Forward", "Settings"]);
    expect(bar()!.querySelector("[data-rail-toggle]")!.className).toContain("size-[22px]");
  });

  it("leaves the rail's button to Simple's sidebar while its corner is on screen", async () => {
    await mount(createElement(WindowFrameBar, { railInSidebar: true }));
    expect(bar()!.querySelector("[data-rail-toggle]")).toBeNull();
    expect([...bar()!.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")), "Back and Forward stay: the sidebar shows its own only when there is no frame bar").toEqual(["Back", "Forward", "Settings"]);
  });

  it("spans the window under its rail, so the place it names sits in the window's middle with equal sides", async () => {
    await mount(createElement(WindowFrameBar));
    const classes = bar()!.className.split(" ");
    expect(classes, "out under the rail, as far as the page moved").toContain("ml-[calc(-1*var(--rail-beside,0px))]");
    expect(classes, "three columns: the two sides share what is left equally and never shrink below their buttons; the middle gives way first")
      .toContain("grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)]");
    expect([...bar()!.children].map((child) => child.getAttribute("data-frame-bar-start") !== null ? "start" : child.hasAttribute("data-window-place") ? "place" : "end"))
      .toEqual(["start", "place", "end"]);
  });

  it("names the place on screen in its middle, with its mark, quiet and in one line, and keeps it part of the drag region", async () => {
    await mount(createElement(WindowFrameBar));
    expect(middle()!.textContent).toBe("MCMy Cloud");
    expect(middle()!.className.split(" ")).toEqual(expect.arrayContaining(["text-ink-secondary", "min-w-0"]));
    expect(middle()!.querySelector("span:last-child")!.className).toContain("truncate");
    expect(middle()!.querySelector("[aria-hidden='true']")!.getAttribute("style"), "the rail's tile, small, in the place's colour").toContain("width: 16px; height: 16px");
    expect(middle()!.closest("button, a, [role='button']"), "no control: it drags the window like the rest of the bar").toBeNull();
  });

  it.each([
    [{ local: true, name: "Mac mini" }, {}, "This computer"],
    [{ local: true, name: "Lab", localPath: "/Users/me/lab" }, {}, "Lab"],
    [{ local: false, name: "Saved name", home: true }, {}, "Saved name"],
    [{ local: false, name: "My Cloud", home: true }, {}, "My Cloud"],
    [{ local: false, name: "Acme", role: "Admin" }, { team: { name: "Acme" } }, "Acme"],
    [{ local: false, name: "Office", origin: "https://office.example" }, {}, "Office"],
  ] as const)("names %o as it should", async (shown, config, name) => {
    place = { ...shown };
    fixture.config = config;
    await mount(createElement(WindowFrameBar));
    expect(middle()!.querySelector("span:last-child")!.textContent).toBe(name);
    expect(Boolean(middle()!.querySelector("svg.lucide-laptop")), "This computer's laptop").toBe(shown.local);
  });

  it("leaves the room after the traffic lights to the places' tabs: no rail button, and the place named in the middle until main lays tabs there", async () => {
    fixture.tabs = true;
    let beside = false;
    Object.assign(window, { ogb: { workspaces: { state: async () => place, onChanged: () => () => {}, menu: async () => {}, places: async () => ({ places: [], add: {}, ...(beside ? { beside: true, tabs: true } : {}) }) } } });
    await mount(createElement(WindowFrameBar));
    expect(fixture.tabsRoom).toHaveBeenLastCalledWith(true);
    expect(bar()!.className.split(" "), "40px tall").toContain("h-10");
    expect(fixture.frameDrawn, "and main centres the lights in it").toHaveBeenLastCalledWith(true, 40);
    const room = () => bar()!.querySelector("[data-frame-bar-start] [data-frame-tabs-room]")!;
    expect(room().className.split(" "), "one place: a sliver, so pinned pages keep their spot").toEqual(expect.arrayContaining(["h-10", "w-px"]));
    expect(room().className.split(" ")).not.toContain("flex-1");
    expect(room().nextElementSibling?.hasAttribute("data-frame-pinned-pages") ?? true, "pinned pages follow the room").toBe(true);
    expect(bar()!.querySelector("[data-rail-toggle]"), "tabs have no button that hides them").toBeNull();
    expect(middle()!.textContent, "one place: a plain bar that names it").toBe("MCMy Cloud");
    await act(async () => root!.unmount());
    beside = true;
    await refreshPlaces();
    await mount(createElement(WindowFrameBar));
    expect(middle(), "two places: the tabs name them").toBeNull();
    expect(room().className.split(" "), "the bar's start, up to its middle, and the bar's height").toEqual(expect.arrayContaining(["flex-1", "h-10", "min-w-28"]));
    expect(bar()!.children, "the middle stays, empty, so the sides keep their share").toHaveLength(3);
    // The rail's own view lies over the room and draws the tabs; a drag region of this page under it takes its clicks.
    // jsdom drops -webkit-app-region, so read the stylesheet rule that cuts the room out of the bar's drag region.
    const noDragRule = /([^{}]*)\{\s*-webkit-app-region:\s*no-drag;/u.exec(readFileSync(join(process.cwd(), "src/styles.css"), "utf8").split("Window drag regions.")[1] ?? "");
    expect(noDragRule?.[1], "the tabs' room is no drag region, so clicks reach the tabs").toContain("[data-window-drag] [data-frame-tabs-room]");
  });

  it("leaves no room for tabs where the frame is off or the window has its own title bar", async () => {
    fixture.tabs = true;
    fixture.windowChrome = "native";
    await mount(createElement(WindowFrameBar));
    expect(fixture.tabsRoom).toHaveBeenLastCalledWith(false);
  });

  it("names nothing where main says nothing (a browser, a remote client, an older app)", async () => {
    delete (window as { ogb?: unknown }).ogb;
    await mount(createElement(WindowFrameBar));
    expect(middle()).toBeNull();
    expect(bar()!.children).toHaveLength(3);
  });

  it("leaves the caption buttons the right end on Windows, and draws nothing where the window has its own title bar", async () => {
    fixture.windowChrome = "win-caption";
    await mount(createElement(WindowFrameBar));
    expect(host.querySelector("[data-frame-bar-start]")!.className).toContain("pl-[calc(var(--rail-beside,0px)+8px)]");
    expect(host.querySelector("[data-frame-bar-end]")!.className).toContain("pr-[140px]");
    await act(async () => root!.unmount());
    fixture.windowChrome = "native";
    await mount(createElement(WindowFrameBar));
    expect(bar()).toBeNull();
  });

  it("draws nothing on Linux CSD so GNOME integrates window controls into the app's own top headerbar", async () => {
    fixture.windowChrome = "linux-csd";
    fixture.windowControlsLayout = { left: [], right: ["minimize", "maximize", "close"] };
    await mount(createElement(WindowFrameBar));
    expect(bar()).toBeNull();
    expect(fixture.frameDrawn).not.toHaveBeenCalled();
  });

  it("tells main it draws the frame, so the traffic lights move into its bar; a window with its own title bar says nothing", async () => {
    await mount(createElement(WindowFrameBar));
    expect(fixture.frameDrawn).toHaveBeenCalledTimes(1);
    expect(fixture.frameDrawn, "with its height, which the lights are centred in").toHaveBeenCalledWith(true, 28);
    await act(async () => root!.unmount());
    fixture.windowChrome = "native";
    await mount(createElement(WindowFrameBar));
    expect(fixture.frameDrawn).toHaveBeenCalledTimes(1);
  });

  it("draws nothing once the person turned the frame off, and tells main it draws none, so the traffic lights go back", async () => {
    fixture.windowFrame = false;
    await mount(createElement(WindowFrameBar));
    expect(bar()).toBeNull();
    expect(fixture.frameDrawn).toHaveBeenLastCalledWith(false, 28);
    fixture.windowFrame = true;
    await act(async () => root!.render(createElement(WindowFrameBar)));
    expect(bar()).not.toBeNull();
    expect(fixture.frameDrawn).toHaveBeenLastCalledWith(true, 28);
  });

  it("opens the app's settings", async () => {
    await mount(createElement(WindowFrameBar));
    await act(async () => bar()!.querySelector<HTMLButtonElement>("[data-frame-settings]")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true });
  });

  it("holds the Notifications bell beside Settings, with the unread count, and it opens and closes the tray", async () => {
    fixture.notifications = [{ read: false }, { read: true }, { read: false }];
    await mount(createElement(WindowFrameBar, { notifications: true }));
    const bell = () => bar()!.querySelector<HTMLButtonElement>("[data-notification-bell]")!;
    expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 unread");
    expect(bell().textContent, "the unread count on the bell").toBe("2");
    expect(bell().className.split(" ")).toEqual(expect.arrayContaining(["size-[22px]", "relative"]));
    expect(bell().getAttribute("aria-pressed")).toBe("false");
    const order = [...bar()!.querySelectorAll("button")].map((button) => button.hasAttribute("data-notification-bell") ? "bell" : button.getAttribute("aria-label"));
    expect(order, "right before Settings, at the right end").toEqual(["Hide your computers", "Back", "Forward", "bell", "Settings"]);
    await act(async () => bell().click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleNotifications" });
    fixture.notificationsOpen = true;
    await act(async () => root!.render(createElement(WindowFrameBar, { notifications: true })));
    expect(bell().getAttribute("aria-pressed"), "it stays in the bar while the tray is open, to close it").toBe("true");
    expect(bell().className.split(" ")).toContain("text-accent");
  });

  it("has no bell where the tray is off (turned off, a remote client, the calendar)", async () => {
    await mount(createElement(WindowFrameBar));
    expect(bar()!.querySelector("[data-notification-bell]")).toBeNull();
  });

  it("shows a download arrow in the accent while an update waits, its words in its name, and the sidebar's round buttons step aside for it", async () => {
    fixture.update = { status: "downloading", percent: 45.4 };
    await mount(createElement("div", null, createElement(WindowFrameBar), createElement("aside", null, createElement(UpdateIndicator))));
    const arrow = () => bar()!.querySelector<HTMLButtonElement>("[data-update-indicator]")!;
    expect(arrow().textContent, "an icon, no words on the bar").toBe("");
    expect(arrow().getAttribute("aria-label")).toBe("Downloading an update, 45%");
    expect(arrow().className.split(" ")).toEqual(expect.arrayContaining(["size-[22px]", "text-accent"]));
    expect(arrow().querySelector("svg")!.getAttribute("class"), "it pulses while it downloads").toContain("animate-pulse");
    expect(host.querySelector("aside")!.innerHTML, "one update button in a framed window").toBe("");
    const order = [...bar()!.querySelectorAll("button")].map((button) => button.hasAttribute("data-update-indicator") ? "update" : button.getAttribute("aria-label"));
    expect(order, "before Settings, at the right end").toEqual(["Hide your computers", "Back", "Forward", "update", "Settings"]);
    fixture.update = { status: "downloaded", version: "0.1.136" };
    await act(async () => root!.render(createElement(WindowFrameBar)));
    expect(arrow().getAttribute("aria-label")).toContain("0.1.136");
    expect(arrow().querySelector("svg")!.getAttribute("class")).not.toContain("animate-pulse");
    fixture.windowChrome = "native";
    await act(async () => root!.render(createElement(UpdateIndicator)));
    expect(host.querySelector("[data-update-indicator='downloaded']"), "unframed, the sidebar keeps its own").not.toBeNull();
  });

  const simpleWindow = (sidebarUpdate: boolean) =>
    createElement("div", null, createElement(WindowFrameBar, { sidebarUpdate }), createElement("aside", null, createElement(UpdateIndicator)));
  const sidebarButton = () => host.querySelector<HTMLButtonElement>("aside [data-update-indicator]");

  it("in Simple leaves the update to the sidebar's blue button, the only one, while the sidebar is on screen", async () => {
    setAdvancedMode(false);
    fixture.update = { status: "downloaded", version: "0.1.176" };
    await mount(simpleWindow(true));
    expect(bar()!.querySelector("[data-update-indicator]"), "no arrow on the bar").toBeNull();
    expect(sidebarButton()!.className.split(" ")).toEqual(expect.arrayContaining(["bot-button", "size-9", "rounded-full"]));
    expect(host.querySelectorAll("[data-update-indicator]")).toHaveLength(1);
  });

  it("in Simple keeps the bar's arrow while the sidebar is hidden, so an update always has a button", async () => {
    setAdvancedMode(false);
    fixture.update = { status: "downloaded", version: "0.1.176" };
    await mount(createElement(WindowFrameBar, { sidebarUpdate: false }));
    expect(bar()!.querySelector("[data-update-indicator='downloaded']")).not.toBeNull();
  });

  it("in Advanced keeps the bar's arrow and the sidebar's round buttons step aside", async () => {
    fixture.update = { status: "downloading", percent: 10 };
    await mount(simpleWindow(false));
    expect(bar()!.querySelector("[data-update-indicator='downloading']")).not.toBeNull();
    expect(sidebarButton()).toBeNull();
  });

  it("shows no update button anywhere while there is none, or once the app has updated", async () => {
    for (const [advanced, update] of [[false, null], [false, { status: "idle" }], [false, { status: "checking" }], [true, { status: "idle" }], [false, { status: "handed-off" }]] as const) {
      setAdvancedMode(advanced);
      fixture.update = update;
      await mount(simpleWindow(!advanced));
      expect(host.querySelector("[data-update-indicator]"), `${advanced ? "Advanced" : "Simple"}, ${update?.status ?? "no updater"}`).toBeNull();
      await act(async () => root!.unmount());
      root = null;
    }
  });
});

describe("the bell on the window's edge, for windows without the top bar", () => {
  it("is the same bell at the edge's size, with the unread count, and steps away while the tray is open", async () => {
    fixture.notifications = [{ read: false }];
    await mount(createElement(NotificationRail));
    const bell = host.querySelector<HTMLButtonElement>("aside [data-notification-bell]")!;
    expect(bell.getAttribute("aria-label")).toBe("Notifications, 1 unread");
    expect(bell.className.split(" ")).toEqual(expect.arrayContaining(["size-8", "relative"]));
    await act(async () => bell.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleNotifications" });
    fixture.notificationsOpen = true;
    await act(async () => root!.render(createElement(NotificationRail)));
    expect(host.querySelector("aside")).toBeNull();
  });

  it("keeps the page up when main says, after the first draw, that the person turned the window frame off", async () => {
    // A Mac draws the frame until main's capabilities arrive; a saved "Window frame: off" then takes the bar away.
    fixture.tabs = true;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = () => createElement(PageBoundary, null, createElement(WindowFrameBar));
    await mount(page());
    expect(bar()).not.toBeNull();
    fixture.windowFrame = false;
    await act(async () => root!.render(page()));
    quiet.mockRestore();
    expect(host.querySelector('[role="alert"]')?.textContent ?? null).toBeNull();
    expect(bar()).toBeNull();
  });
});

describe("Simple's sidebar corner", () => {
  // A sidebar `width` wide from 0: 78px tiles 4px apart, centred.
  const row = (count: number, width: number, top = 10) => {
    const span = count * 82 - 4, left = (width - span) / 2;
    return Array.from({ length: count }, (_, index) => ({ top, left: left + index * 82, right: left + index * 82 + 78 }));
  };
  const grid = (width: number) => ({ left: 0, right: width });

  it("lets the tiles rise into the corner only while their first row fits between the rail's button and Inbox, Search and New", () => {
    expect(tilesClearCorner(row(1, 280), grid(280)), "the usual sidebar: the corner's buttons leave a tile no room").toBe(false);
    expect(tilesClearCorner(row(1, 400), grid(400))).toBe(true);
    expect(tilesClearCorner(row(2, 400), grid(400))).toBe(true);
    expect(tilesClearCorner(row(3, 400), grid(400))).toBe(false);
    expect(tilesClearCorner([...row(2, 400), ...row(3, 400, 106)], grid(400)), "a second row under it changes nothing").toBe(true);
    expect(tilesClearCorner([{ top: 10, left: 20, right: 98 }], grid(400)), "a tile under the rail's button").toBe(false);
    expect(tilesClearCorner([], grid(400))).toBe(false);
  });
});
