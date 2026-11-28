// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { PHONE_LAYOUT } from "@/lib/use-media-query";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: false, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { setSidebarSort } = await import("@/lib/sidebar-preferences");
const { userSectionId } = await import("@/lib/sidebar-layout");

const bot = (id: string, at: number, extra: Partial<Bot> = {}): Bot => ({
  id, name: id[0]!.toUpperCase() + id.slice(1), threadId: `${id}-t`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: `${id}-t`, title: "Chat", createdAt: 1, lastThreadOrderAt: at }], ...extra,
});
const dispatch = vi.fn();
let host: HTMLDivElement;
let root: Root;
let phone = false;
const render = (bots: Bot[]) => flushSync(() => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, connected: true, bots, sections: ["Ops", "Sales"], selectedId: bots[0]!.id }, dispatch,
    flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(Sidebar, { open: true, onClose: () => {} }),
})));

beforeEach(() => {
  dispatch.mockReset();
  localStorage.clear();
  phone = false;
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: phone && query === PHONE_LAYOUT, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }) as unknown as MediaQueryList);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  setSidebarSort("manual");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-bot-row]")].map((row) => row.dataset.sidebarBotRow);
const departments = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-section-id]")]
  .map((section) => section.dataset.sidebarSectionId).filter((id) => id?.startsWith("section:"));
const draggable = (id: string) => document.querySelector(`[data-sidebar-bot-row="${id}"]`)?.closest('[draggable="true"]') != null;

// Saved order: Ops (bravo, delta) then Sales (charlie, echo). Charlie, in the last department, spoke most recently.
const team = (deltaAt = 2) => [
  bot("bravo", 3, { section: "Ops" }), bot("delta", deltaAt, { section: "Ops" }),
  bot("charlie", 9, { section: "Sales" }), bot("echo", 1, { section: "Sales" }),
];

describe("sorting the sidebar by recent activity", () => {
  it("keeps the saved order while the setting is off", () => {
    setSidebarSort("manual");
    render(team());
    expect(departments()).toEqual([userSectionId("Ops"), userSectionId("Sales")]);
    expect(rows()).toEqual(["bravo", "delta", "charlie", "echo"]);
    expect(draggable("delta")).toBe(true);
  });

  it("lists the most recently active department and bot first once it is on, and turns dragging off", () => {
    setSidebarSort("recent");
    render(team());
    expect(departments()).toEqual([userSectionId("Sales"), userSectionId("Ops")]);
    expect(rows()).toEqual(["charlie", "echo", "bravo", "delta"]);
    expect(draggable("delta")).toBe(false);
  });

  it("moves a bot and its department up when new activity arrives, and back when the setting is turned off", () => {
    setSidebarSort("recent");
    render(team());
    render(team(20));
    expect(departments()).toEqual([userSectionId("Ops"), userSectionId("Sales")]);
    expect(rows()).toEqual(["delta", "bravo", "charlie", "echo"]);
    flushSync(() => setSidebarSort("manual"));
    expect(rows()).toEqual(["bravo", "delta", "charlie", "echo"]);
  });

  it("sorts the phone's list the same way", () => {
    phone = true;
    setSidebarSort("recent");
    render(team());
    expect(departments()).toEqual([userSectionId("Sales"), userSectionId("Ops")]);
    expect(rows()).toEqual(["charlie", "echo", "bravo", "delta"]);
  });
});
