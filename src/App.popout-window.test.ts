// @vitest-environment happy-dom
// A chat's own window (popout=1 on its address: electron/chat-popout-windows.mjs opens it) shows the chat without the
// sidebar, the bot list's button or the window title of the whole app.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot } from "./state/store";

let state: AppState;
vi.mock("./state/store", async (original) => ({
  ...await original<typeof import("./state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
  useStore: () => ({ state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
let host: HTMLDivElement, root: Root;

const scout = {
  id: "scout", threadId: "main", name: "Scout", title: "", description: "", color: "chrome", notifications: true, unread: false,
  messages: [{ id: "hello", role: "bot", kind: "text", text: "Hello", at: 1 }], tasks: [{ threadId: "main", title: "Main", createdAt: 1 }],
  modelSelection: { instanceId: "claude", model: "sonnet" },
} as unknown as Bot;

/** The app at `at`: a fresh module registry each time, as a window that opens on that address. */
async function open(at: string) {
  window.history.replaceState(window.history.state, "", at);
  vi.resetModules();
  const { default: App } = await import("./App");
  state = { ...initialState, connected: true, hydrated: true, bots: [scout], selectedId: "scout", config: {} as AppState["config"],
    instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] }, snapshot: { state: "available", authenticated: true } }] };
  await act(async () => { root.render(createElement(App)); for (let turn = 0; turn < 6; turn++) await new Promise((done) => setTimeout(done, 0)); });
}
const has = (selector: string) => host.ownerDocument.querySelector(selector) !== null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  localStorage.clear(); sessionStorage.clear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("the main window shows the sidebar and the bot list's button; a chat's own window shows only the chat", async () => {
  await open("/");
  expect(has("[data-sidebar-root]")).toBe(true);
  expect(has("[data-under-panels]")).toBe(true);
  await act(async () => root.unmount());
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await open("/?thread=main&bot=scout&popout=1");
  expect(has("[data-sidebar-root]")).toBe(false);
  expect(has("[data-under-panels]")).toBe(false);
  expect(has("[data-chathead-pill]")).toBe(true);
  expect(document.title).toContain("Scout");
  expect(location.search).toContain("popout=1");
});
