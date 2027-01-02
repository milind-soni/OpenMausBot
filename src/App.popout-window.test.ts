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

/** The app at `at`: a fresh module registry each time, as a window that opens on that address; `prepare` runs in that
 * registry before the page draws. */
async function open(at: string, bots: Bot[] = [scout], extra: Partial<AppState> = {}, prepare?: (popout: typeof import("./lib/chat-popout")) => void) {
  window.history.replaceState(window.history.state, "", at);
  vi.resetModules();
  const { default: App } = await import("./App");
  prepare?.(await import("./lib/chat-popout"));
  state = { ...initialState, connected: true, hydrated: true, bots, selectedId: "scout", config: {} as AppState["config"], ...extra,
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

const sideScout = { ...scout, tasks: [...(scout.tasks ?? []), { threadId: "side", title: "Side", createdAt: 2 }] } as unknown as Bot;
const reopen = async () => {
  await act(async () => root.unmount());
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
};

it("a chat's own window draws no other chat until the one it was opened for is on screen", async () => {
  // The page loaded on the bot's main thread; the window was opened for another of the bot's threads.
  await open("/?thread=side&bot=scout&popout=1", [sideScout]);
  expect(has("[data-own-chat-waiting]")).toBe(true);
  expect(has("[data-chathead-pill]")).toBe(false);
  expect(document.title).toContain("Scout");
  expect((await import("./lib/chat-popout")).ownChatWaitOver()).toBe(false);
  // A switch under way to it is still no chat to draw.
  await reopen();
  await open("/?thread=side&bot=scout&popout=1", [{ ...sideScout, switchingTo: "side" } as unknown as Bot]);
  expect(has("[data-own-chat-waiting]")).toBe(true);
  expect(has("[data-chathead-pill]")).toBe(false);
  expect((await import("./lib/chat-popout")).ownChatWaitOver()).toBe(false);
  // Once that thread is on screen, the window is the chat.
  await reopen();
  await open("/?thread=side&bot=scout&popout=1", [{ ...sideScout, threadId: "side" } as unknown as Bot]);
  expect(has("[data-own-chat-waiting]")).toBe(false);
  expect(has("[data-chathead-pill]")).toBe(true);
  expect((await import("./lib/chat-popout")).ownChatWaitOver()).toBe(true);
});

it("a chat's own window shows the chat its bot has, with the notice, once the chat proves gone", async () => {
  await open("/?thread=gone&bot=scout&popout=1", [sideScout], { notice: { kind: "thread-gone", botName: null } });
  expect(has("[data-own-chat-waiting]")).toBe(false);
  expect(has("[data-chathead-pill]")).toBe(true);
});

it("a notice about anything else does not end the wait", async () => {
  await open("/?thread=side&bot=scout&popout=1", [sideScout], { notice: { kind: "note", botName: null, text: "Could not save" } });
  expect(has("[data-own-chat-waiting]")).toBe(true);
  expect(has("[data-chathead-pill]")).toBe(false);
});

it("a switch to the chat that fails ends the wait: the window shows the chat its bot has, with what went wrong", async () => {
  const failed = (popout: typeof import("./lib/chat-popout")) => popout.ownChatSwitchFailed({ botId: "scout", threadId: "side" });
  await open("/?thread=side&bot=scout&popout=1", [sideScout], { error: "The chat could not be opened" }, failed);
  expect(has("[data-own-chat-waiting]")).toBe(false);
  expect(has("[data-chathead-pill]")).toBe(true);
  expect(host.ownerDocument.querySelector('[role="alert"]')?.textContent).toContain("The chat could not be opened");
  // Another chat's failed switch is no news of this one, and a switch under way is still waited for.
  await reopen();
  await open("/?thread=side&bot=scout&popout=1", [sideScout], {}, (popout) => popout.ownChatSwitchFailed({ botId: "scout", threadId: "other" }));
  expect(has("[data-own-chat-waiting]")).toBe(true);
  await reopen();
  await open("/?thread=side&bot=scout&popout=1", [{ ...sideScout, switchingTo: "side" } as unknown as Bot], {}, failed);
  expect(has("[data-own-chat-waiting]")).toBe(true);
  expect(has("[data-chathead-pill]")).toBe(false);
});

it("a room the selection restored is neither drawn nor named while the chat is waited for", async () => {
  const room = { id: "launch", name: "Launch week", threadId: "launch-t", memberIds: [], createdAt: 1, messages: [], tasks: [], unread: false } as unknown as AppState["groups"][number];
  await open("/?thread=side&bot=scout&popout=1", [sideScout], { groups: [room], selectedId: "launch" });
  expect(has("[data-own-chat-waiting]")).toBe(true);
  expect(host.textContent).not.toContain("Launch week");
  expect(document.title).toContain("Scout");
  expect(document.title).not.toContain("Launch week");
});
