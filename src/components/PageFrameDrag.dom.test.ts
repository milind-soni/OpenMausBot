// @vitest-environment happy-dom
// The tabs over a page of this app's own (waking My Cloud, "Can't reach My Cloud", pairing, signing in) take their clicks
// only while the room PageFrameBar leaves for them is out of the window's drag region. Electron builds that region in
// document order, whatever the z-index: each drag box is added and each no-drag box cut out, in turn. So a drag box that
// comes after the room covers it again, and a click there moves the window instead of reaching the tabs (0.1.202's dead
// tabs). A DOM click can't see that; this reads each page's drag boxes in document order instead. With no layout here,
// every box is taken to cover the room, as HomeScreen's <main> does: nothing that drags may come after the room.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HomeBridge, HomeView } from "../../electron/home-window.mjs";
import { setLocale } from "@/lib/i18n";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children,
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: "mac-inset", windowFrame: undefined }, ready: true }),
}));
vi.mock("../lib/session", async (original) => ({ ...await original<typeof import("../lib/session")>(), readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }) }));

const { PageFrame } = await import("./PageFrameBar");
const { HomeScreen, SignedOutAtHome } = await import("./HomeScreen");
const { PairPage, TeamLeftPage } = await import("../pair/PairPage");
const { BrowserSignInPage } = await import("../pair/BrowserSignInPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const settle = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

/** An element's drag region as Electron reads it: the page's own inline style (happy-dom drops -webkit-app-region from
 * the DOM, so it is read from React's props), or the rules styles.css keeps for a drag bar: `[data-window-drag]` drags,
 * and its tabs' room doesn't. */
function region(element: Element): "drag" | "no-drag" | null {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  const style = key ? (element as unknown as Record<string, { style?: Record<string, unknown> }>)[key]?.style : undefined;
  if (style?.WebkitAppRegion === "drag" || style?.WebkitAppRegion === "no-drag") return style.WebkitAppRegion;
  if (element.matches("[data-window-drag] [data-frame-tabs-room]")) return "no-drag";
  return element.hasAttribute("data-window-drag") ? "drag" : null;
}

/** Every element with a drag region, in document order (the whole document: a portal counts too). */
function regions(): Array<{ element: Element; region: "drag" | "no-drag" }> {
  return [...document.querySelectorAll("*")].flatMap((element) => { const value = region(element); return value ? [{ element, region: value }] : []; });
}

const label = (element: Element) => `${element.tagName.toLowerCase()}${[...element.attributes].filter((a) => a.name.startsWith("data-")).map((a) => `[${a.name}]`).join("")}`;

/** The drag boxes that come after the tabs' room: each would cover it again. */
function dragsAfterTheRoom(): string[] {
  const list = regions(), at = list.findIndex((entry) => entry.element.hasAttribute("data-frame-tabs-room"));
  expect(at, "the bar's room for the tabs is there").toBeGreaterThanOrEqual(0);
  expect(list[at]!.region, "the room itself is out of the drag").toBe("no-drag");
  return list.slice(at + 1).filter((entry) => entry.region === "drag").map((entry) => label(entry.element));
}

async function mount(page: ReactNode) {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(PageFrame, null, page)); });
  await settle();
}

function homeBridge(view: HomeView): HomeBridge {
  return { state: vi.fn(async () => view), onState: vi.fn(() => () => {}), retry: vi.fn(async () => view), signIn: vi.fn(async () => {}), repair: vi.fn(() => new Promise<void>(() => {})) };
}

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));
  Object.assign(window, { ogb: { rail: { drawsFrame: vi.fn(async () => {}), tabs: vi.fn(async () => {}) },
    workspaces: { places: vi.fn(async () => ({ places: [], add: { cloud: false, link: false, address: false }, beside: true, tabs: true })), onChanged: vi.fn(() => () => {}),
      state: vi.fn(async () => ({ local: true, name: "This computer" })) } } });
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("the check sees a page that drags the window: HomeScreen's <main> drags, and a bar put before it would be covered", async () => {
  await mount(createElement(HomeScreen, { bridge: homeBridge({ screen: "waking" }) }));
  expect(regions().some((entry) => entry.element.matches("main[data-home-screen]") && entry.region === "drag"), "HomeScreen's own drag is read").toBe(true);
  // The order this file guards against, built by hand: the bar first, then a page that drags all of it.
  await act(async () => root?.unmount());
  root = createRoot(host);
  await act(async () => { root!.render(createElement("div", null, createElement("div", { "data-window-drag": "" }, createElement("div", { "data-frame-tabs-room": "" })), createElement("main", { style: { WebkitAppRegion: "drag" } }))); });
  expect(dragsAfterTheRoom()).toEqual(["main"]);
});

const SCREENS: HomeView[] = [
  { screen: "opening" }, { screen: "waking" }, { screen: "moving" }, { screen: "setup", step: "reserving" },
  { screen: "offline", cause: "no_answer" }, { screen: "offline", cause: "network", host: "my.cloud.example" },
  { screen: "signin" }, { screen: "plan", machine: "stopped" }, { screen: "ended", removable: true }, { screen: "checkout" }, { screen: "payment", removable: true },
];

it.each(SCREENS.map((view) => [`${view.screen}${"cause" in view && view.cause ? `/${view.cause}` : ""}`, view] as const))("/home %s: nothing drags after the tabs' room", async (_name, view) => {
  await mount(createElement(HomeScreen, { bridge: { ...homeBridge(view), remove: vi.fn(async () => "removed" as const) }, manage: vi.fn(async () => {}) }));
  expect(host.querySelector("[data-home-screen]")?.getAttribute("data-home-screen")).toBe(view.screen);
  expect(dragsAfterTheRoom()).toEqual([]);
});

it("My Cloud's page while its session is signed in again: nothing drags after the tabs' room", async () => {
  await mount(createElement(SignedOutAtHome, { bridge: { repair: () => new Promise<void>(() => {}) }, fallback: null }));
  expect(host.querySelector("[data-home-screen]")).not.toBeNull();
  expect(dragsAfterTheRoom()).toEqual([]);
});

it("pairing, a browser's sign-in and a team left: nothing drags after the tabs' room", async () => {
  for (const page of [createElement(PairPage, { initialCode: null }), createElement(PairPage, { initialCode: null, reason: "Your session ended." }),
    createElement(BrowserSignInPage, { credential: "x", owner: "someone" }), createElement(TeamLeftPage, { team: "Studio" })]) {
    await mount(page);
    expect(host.querySelector("main"), "the page is there").not.toBeNull();
    expect(dragsAfterTheRoom()).toEqual([]);
    await act(async () => root?.unmount()); root = null;
  }
});
