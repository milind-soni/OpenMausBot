// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ windowFrame: true as boolean, unread: true }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: "mac-inset", windowFrame: fixture.windowFrame }, ready: true }),
}));
vi.mock("./announcements/use-announcements", () => ({ useAnnouncements: () => ({ unread: fixture.unread }) }));

import { setLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { initialState, StoreContext } from "@/state/store";
import { FrameBarShortcuts, RailFootRelay } from "./RailFoot";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { document.body.innerHTML = ""; delete (window as { ogb?: unknown }).ogb; vi.unstubAllGlobals(); setAdvancedMode(false); });

const dispatch = vi.fn();
const inStore = (child: ReturnType<typeof createElement>) => createElement(StoreContext.Provider,
  { value: { state: initialState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } }, child);

it("the frame's top bar draws the foot's entries in its own button look, and the page opens them itself", async () => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no" }), { status: 401, headers: { "content-type": "application/json" } })));
  const railAct = vi.fn(async () => {});
  Object.assign(window, { ogb: { rail: { act: railAct } } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(inStore(createElement(FrameBarShortcuts, { bar: "bar-button" }))); });
  const entry = (name: string) => host.querySelector<HTMLElement>(`[data-sidebar-shortcut="${name}"]`)!;
  expect(host.querySelector("[data-rail-shortcuts]")!.className).not.toContain("flex-col");
  expect(entry("team-map").className).toContain("bar-button");
  expect(entry("announcements").getAttribute("aria-label")).toBe("Announcements · New announcements");
  expect(entry("announcements").querySelector("[data-shortcut-dot]")).not.toBeNull();
  expect(entry("help")).not.toBeNull();
  await act(async () => { entry("team-map").click(); });
  await act(async () => { entry("announcements").click(); });
  expect(dispatch.mock.calls).toEqual([[{ type: "showTeamMap" }], [{ type: "showAnnouncements" }]]);
  expect(railAct).not.toHaveBeenCalled();
  await act(async () => { root.unmount(); });
});

it("the page tells the rail to leave its foot out only while the top bar shows the entries: Simple, in a framed window", async () => {
  const setUnread = vi.fn(async () => {});
  Object.assign(window, { ogb: { rail: { setUnread, onAct: () => () => {} } } });
  const host = document.createElement("div"); document.body.append(host);
  const said = async (advanced: boolean, framed: boolean) => {
    setAdvancedMode(advanced); fixture.windowFrame = framed; setUnread.mockClear();
    const root = createRoot(host);
    await act(async () => { root.render(inStore(createElement(RailFootRelay))); });
    await act(async () => { root.unmount(); });
    return setUnread.mock.calls.at(-1);
  };
  expect(await said(false, true)).toEqual([null]);
  expect(await said(true, true)).toEqual([true]);
  expect(await said(false, false)).toEqual([true]);
});
