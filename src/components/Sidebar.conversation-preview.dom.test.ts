// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, reducer, StoreProvider, type Bot } from "@/state/store";

const network = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: network }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");
const { ThreadsPage, forgetConversationLines } = await import("./bot-panel/Conversations");
let report: (entries: { target: Element; isIntersecting: boolean }[]) => void;
class Observer {
  constructor(callback: typeof report) { report = callback; }
  observe() {}
  unobserve() {}
  disconnect() {}
}

const bot: Bot = {
  id: "preview-bot", threadId: "open", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, modelSelection: { instanceId: "fake", model: "test" },
  messages: [{ id: "open-message", role: "bot", kind: "text", text: "Open conversation", at: 10 }],
  projects: [{ id: "folder", name: "Folder" }],
  tasks: [
    { threadId: "open", title: "New thread", createdAt: 10 },
    { threadId: "first", title: "New thread", createdAt: 9 },
    { threadId: "second", title: "New thread", createdAt: 8 },
    { threadId: "folded", title: "Folded", createdAt: 7, projectId: "folder" },
  ],
};
let host: HTMLDivElement;
let root: Root;
const render = async (hidden = false) => act(async () => root.render(createElement(BotThreadList, {
  ...botRowProps(initialState, vi.fn(), bot, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true, hidden,
})));
const row = (id: string) => host.querySelector(`[data-sidebar-thread-row="${id}"]`)!;
const visible = async (id: string) => act(async () => {
  report([{ target: row(id).parentElement!.parentElement!, isIntersecting: true }]);
});
const panelFinds = async (text: string) => {
  const input = host.querySelector<HTMLInputElement>("[data-conversations-query]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return [...host.querySelectorAll("[data-conversation]")].map((element) => element.getAttribute("data-conversation"));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  localStorage.clear();
  forgetConversationLines();
  network.mockReset();
  network.mockImplementation(async (path: string) => ({ messages: [{ id: path, role: "bot", kind: "text", text: path.includes("first") ? "First answer" : "Second answer", at: 10 }] }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("distinguishes identical titles with their visible conversation lines", async () => {
  await render();
  expect(network).not.toHaveBeenCalled();
  await visible("open");
  await visible("first");
  await visible("second");
  expect(row("open").textContent).toContain("Open conversation");
  expect(row("first").textContent).toContain("First answer");
  expect(row("second").textContent).toContain("Second answer");
  expect(row("first").textContent).not.toContain("Untitled chat");
  expect(row("second").textContent).not.toContain("Untitled chat");
  expect(row("first").querySelector('[title="First answer"]')?.className).toContain("truncate");
  expect(network.mock.calls.map(([path]) => path).sort()).toEqual(["/api/threads/first/messages?limit=8", "/api/threads/second/messages?limit=8"]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Collapse Folder threads"]')!.click());
  expect(host.querySelector('[data-sidebar-thread-row="folded"]')).toBeNull();
  await render(true);
  expect(network).toHaveBeenCalledTimes(2);
});

it("refreshes cached sidebar previews and the panel's searched lines after switching the active branch", async () => {
  let branch = "Old branch";
  network.mockImplementation(async (path: string) => ({ messages: [{ id: path, role: "bot", kind: "text", text: path.includes("first") ? branch : "Other conversation", at: 10 }] }));
  const first: Bot = { ...bot, threadId: "first", messages: [
    { id: "old", role: "bot", kind: "text", text: "Old branch", at: 10 },
    { id: "new", role: "bot", kind: "text", text: "New branch", at: 11 },
  ], activeLeafId: "old" };
  let state = { ...initialState, bots: [bot] };
  const tree = (current: Bot) => createElement(BotEditorStore, {
    value: { state, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() },
    children: createElement(Fragment, null,
      createElement(BotThreadList, { ...botRowProps(state, vi.fn(), current, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }),
      createElement(ThreadsPage, { bot: current }),
    ),
  });
  await act(async () => root.render(tree(bot)));
  await visible("first");
  expect(row("first").textContent).toContain("Old branch");
  expect(await panelFinds("Old branch")).toEqual(["first"]);
  state = { ...state, bots: [first] };
  await act(async () => root.render(tree(first)));
  state = reducer(state, { type: "switchBranch", botId: bot.id, threadId: "first", messageId: "new" });
  branch = "New branch";
  await act(async () => root.render(tree(state.bots[0]!)));
  state = { ...state, bots: [bot] };
  await act(async () => root.render(tree(bot)));
  expect(row("first").textContent).toContain("New branch");
  expect(await panelFinds("New branch")).toEqual(["first"]);
  expect(await panelFinds("Old branch")).toEqual([]);
  expect(network.mock.calls.filter(([path]) => path.includes("/first/"))).toHaveLength(2);
  branch = "Remote branch";
  state = reducer(state, { type: "threadActive", threadId: "first", activeLeafId: "remote" });
  await act(async () => root.render(tree(bot)));
  expect(row("first").textContent).toContain("Remote branch");
  expect(await panelFinds("Remote branch")).toEqual(["first"]);
  expect(network.mock.calls.filter(([path]) => path.includes("/first/"))).toHaveLength(3);
});

it("limits concurrent requests and drops queued rows when hidden", async () => {
  const resolve: Array<(value: unknown) => void> = [];
  network.mockImplementation(() => new Promise((done) => { resolve.push(done); }));
  const many = { ...bot, threadId: "open", tasks: [{ threadId: "open", title: "New thread", createdAt: 20 }, ...Array.from({ length: 5 }, (_, i) => ({ threadId: `queued-${i}`, title: "New thread", createdAt: 19 - i }))] };
  await act(async () => root.render(createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), many, { density: "comfortable", query: "thread", onMenu: vi.fn() }), selected: true })));
  for (let i = 0; i < 5; i++) await visible(`queued-${i}`);
  expect(network).toHaveBeenCalledTimes(4);
  await render(true);
  await act(async () => { for (const done of resolve) done({ messages: [] }); });
  expect(network).toHaveBeenCalledTimes(4);
});

it("lets the panel load all conversations immediately and share sidebar requests", async () => {
  const pending: Array<(page: unknown) => void> = [];
  network.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  const many: Bot = { ...bot, tasks: [{ threadId: "open", title: "New thread", createdAt: 20 }, ...Array.from({ length: 7 }, (_, i) => ({ threadId: `shared-${i}`, title: `Thread ${i}`, createdAt: 19 - i }))] };
  const tree = (panel: boolean, hidden = false) => createElement(StoreProvider, null,
    createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), many, { density: "comfortable", query: "thread", onMenu: vi.fn() }), selected: true, hidden }),
    panel ? createElement(ThreadsPage, { bot: many }) : null,
  );
  await act(async () => root.render(tree(false)));
  for (let i = 0; i < 5; i++) await visible(`shared-${i}`);
  expect(network).toHaveBeenCalledTimes(4);
  await act(async () => root.render(tree(true)));
  const paths = network.mock.calls.map(([path]) => path as string);
  expect(paths).toHaveLength(7);
  expect(new Set(paths).size).toBe(7);
  const sharedSignal = network.mock.calls.find(([path]) => path.includes("shared-0"))![1].signal as AbortSignal;
  await act(async () => root.render(tree(true, true)));
  expect(sharedSignal.aborted).toBe(false);
  await act(async () => { for (const resolve of pending) resolve({ messages: [{ id: "answer", role: "bot", kind: "text", text: "Panel answer", at: 10 }] }); });
  expect(await panelFinds("Panel answer")).toEqual(Array.from({ length: 7 }, (_, i) => `shared-${i}`));
});

it("cancels hidden sidebar requests and retries only after a row becomes visible again", async () => {
  const pending: Array<(page: unknown) => void> = [];
  network.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  await render();
  await visible("first");
  const signal = network.mock.calls[0]![1].signal as AbortSignal;
  await render(true);
  expect(signal.aborted).toBe(true);
  await act(async () => pending[0]!({ messages: [{ id: "old", role: "bot", kind: "text", text: "Old answer", at: 10 }] }));
  await render();
  await visible("first");
  expect(network).toHaveBeenCalledTimes(2);
  await act(async () => pending[1]!({ messages: [{ id: "new", role: "bot", kind: "text", text: "New answer", at: 10 }] }));
  expect(row("first").textContent).toContain("New answer");
  expect(row("first").textContent).not.toContain("Old answer");
});

it("waits for a cancelled request to settle before re-requesting a visible row", async () => {
  const pending: Array<(page: unknown) => void> = [];
  network.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  await render();
  await visible("first");
  await render(true);
  await render();
  await visible("first");
  expect(network).toHaveBeenCalledTimes(1);
  await act(async () => pending[0]!({ messages: [] }));
  expect(network).toHaveBeenCalledTimes(2);
  await act(async () => pending[1]!({ messages: [{ id: "new", role: "bot", kind: "text", text: "New answer", at: 10 }] }));
  expect(row("first").textContent).toContain("New answer");
});

it("does not repopulate a cleared preview cache from a late response", async () => {
  const pending: Array<(page: unknown) => void> = [];
  network.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  await render();
  await visible("first");
  await render(true);
  forgetConversationLines();
  await act(async () => pending[0]!({ messages: [{ id: "old", role: "bot", kind: "text", text: "Old answer", at: 10 }] }));
  await render();
  await visible("first");
  expect(network).toHaveBeenCalledTimes(2);
  await act(async () => pending[1]!({ messages: [] }));
});

it("does not retry a failed sidebar request on an unrelated rerender", async () => {
  network.mockRejectedValue(new Error("offline"));
  await render();
  await visible("first");
  await render();
  expect(network).toHaveBeenCalledTimes(1);
  await render(true);
  await render();
  await visible("first");
  expect(network).toHaveBeenCalledTimes(2);
});

it("waits until the document is visible before starting a sidebar read", async () => {
  const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    await render();
    await visible("first");
    expect(network).not.toHaveBeenCalled();
    state.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(row("first").textContent).toContain("First answer");
  } finally {
    state.mockRestore();
  }
});

it("keeps every expanded panel preview when the list exceeds the shared cache", async () => {
  const tasks = Array.from({ length: 205 }, (_, i) => ({ threadId: `many-${i}`, title: `Thread ${i}`, createdAt: i + 1 }));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(ThreadsPage, { bot: { ...bot, tasks } }))));
  expect(network).toHaveBeenCalledTimes(205);
  expect(host.querySelectorAll("[data-conversation]")).toHaveLength(205);
});

const busyFirst = (updatedAt: number): Bot => ({ ...bot, tasks: bot.tasks!.map((task) => task.threadId === "first" ? { ...task, updatedAt } : task) });
const sidebarOf = (current: Bot) => createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), current, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true });

it("keeps a busy conversation's preview on screen while its newer messages load", async () => {
  const pending: Array<(page: unknown) => void> = [];
  const tree = (current: Bot) => createElement(StoreProvider, null, sidebarOf(current), createElement(ThreadsPage, { bot: current }));
  await act(async () => root.render(tree(busyFirst(20))));
  await visible("first");
  expect(row("first").textContent).toContain("First answer");
  network.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  await act(async () => root.render(tree(busyFirst(21))));
  expect(pending.length).toBeGreaterThan(0);
  expect(row("first").textContent).toContain("First answer");
  expect(host.querySelector('[data-conversation="first"]')?.textContent).toContain("First answer");
  await act(async () => { for (const resolve of pending) resolve({ messages: [{ id: "newer", role: "bot", kind: "text", text: "Newer answer", at: 21 }] }); });
  expect(row("first").textContent).toContain("Newer answer");
  expect(host.querySelector('[data-conversation="first"]')?.textContent).toContain("Newer answer");
});

it("keeps an idle conversation's cached preview while another conversation updates many times", async () => {
  await act(async () => root.render(sidebarOf(busyFirst(20))));
  await visible("first");
  await visible("second");
  expect(row("second").textContent).toContain("Second answer");
  for (let step = 21; step < 21 + 205; step++) await act(async () => root.render(sidebarOf(busyFirst(step))));
  expect(row("second").textContent).toContain("Second answer");
  expect(network.mock.calls.filter(([path]) => path.includes("/second/"))).toHaveLength(1);
});

it("does not let a late answer for an older update replace a newer preview", async () => {
  const pending = new Map<number, (page: unknown) => void>();
  network.mockImplementation(() => new Promise((resolve) => { pending.set(network.mock.calls.length - 1, resolve); }));
  const tree = (current: Bot, sidebar: boolean) => createElement(StoreProvider, null, sidebar ? sidebarOf(current) : null, createElement(ThreadsPage, { bot: current }));
  await act(async () => root.render(tree(busyFirst(30), false)));
  await act(async () => root.render(tree(busyFirst(31), false)));
  const [stale, newest] = network.mock.calls.flatMap(([path], i) => String(path).includes("/first/") ? [i] : []);
  await act(async () => pending.get(newest!)!({ messages: [{ id: "newest", role: "bot", kind: "text", text: "Newest answer", at: 31 }] }));
  await act(async () => pending.get(stale!)!({ messages: [{ id: "stale", role: "bot", kind: "text", text: "Stale answer", at: 30 }] }));
  await act(async () => root.render(tree(busyFirst(31), true)));
  await visible("first");
  expect(row("first").textContent).toContain("Newest answer");
  expect(network.mock.calls.filter(([path]) => String(path).includes("/first/"))).toHaveLength(2);
});

it("hides the old branch's preview while the moved conversation's lines load or fail", async () => {
  const moved = (generation: number) => createElement(BotThreadList, { ...botRowProps({ ...initialState, transcriptGeneration: { first: generation } }, vi.fn(), bot, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true });
  await act(async () => root.render(moved(0)));
  await visible("first");
  expect(row("first").textContent).toContain("First answer");
  network.mockImplementation(async () => { throw new Error("offline"); });
  await act(async () => root.render(moved(1)));
  await visible("first");
  expect(row("first").textContent).not.toContain("First answer");
});
