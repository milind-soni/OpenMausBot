// @vitest-environment happy-dom
// "Open in its own window" on a bot's menu and on a thread's: only where the desktop can open one (its capability, then its
// bridge), and it opens that chat's link.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppState, Bot, Task } from "@/state/store";
import { setThreadsUnfolded } from "@/lib/thread-fold-preferences";

const fixture = vi.hoisted(() => ({ activeView: "chat" as AppState["activeView"], advanced: false, bots: [] as Bot[], chatWindows: false, open: null as ReturnType<typeof vi.fn> | null, selectedId: "" }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { chatWindows: fixture.chatWindows }, ready: true }),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: async () => ({}), useStore: () => ({ state: { ...original.initialState, bots: fixture.bots, config: {}, activeView: fixture.activeView, selectedId: fixture.selectedId }, dispatch: vi.fn() }) };
});
vi.mock("@/lib/session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/thread-preferences")>(), useShowThreads: () => fixture.advanced }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));

const { BotContextMenu } = await import("./SidebarBotMenu");
const { SidebarThreadLabels } = await import("./SidebarThreadLabels");

const LABEL = "Open in its own window";
const now = Date.now();
const task = (threadId: string, title: string, hoursAgo: number): Task => ({ threadId, title, createdAt: now - hoursAgo * 3_600_000, updatedAt: now - hoursAgo * 3_600_000 });
const research = (extra: Partial<Bot> = {}): Bot => ({
  id: "research", threadId: "pricing", name: "Research", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "fake", model: "fake" }, messages: [],
  tasks: [task("pricing", "Competitor pricing", 1), task("deck", "Board deck", 2)], ...extra,
});

let host: HTMLDivElement, root: Root;
const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const itemNamed = (label: string) => menuItems().find((row) => row.textContent?.trim() === label);

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  localStorage.clear();
  setThreadsUnfolded("research", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  fixture.bots = [research()];
  fixture.advanced = false;
  fixture.activeView = "chat";
  fixture.selectedId = "";
  fixture.chatWindows = false;
  fixture.open = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("ogb", { chatPopout: { open: fixture.open } });
});
afterEach(() => { flushSync(() => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

function botMenu(advanced: boolean) {
  fixture.advanced = advanced;
  flushSync(() => root.render(createElement(BotContextMenu, { menu: { botId: "research", x: 10, y: 10 }, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn() })));
  // Simple keeps the item under More, where Copy conversation ID is.
  const more = menuItems().find((row) => row.textContent?.trim() === "More");
  if (more && advanced === false) flushSync(() => more.click());
}

it.each([[false, "Simple"], [true, "Advanced"]])("a bot's %s menu opens the bot's chat in a window of its own, where the desktop can", (advanced) => {
  fixture.chatWindows = false;
  botMenu(advanced);
  expect(itemNamed(LABEL)).toBeUndefined();
  fixture.chatWindows = true;
  botMenu(advanced as boolean);
  const item = itemNamed(LABEL);
  expect(item).toBeDefined();
  flushSync(() => item!.click());
  expect(fixture.open).toHaveBeenCalledWith("openmausbot://thread/pricing?bot=research");
});

it("opens the conversation the bot's row opens: its main one in Simple mode while the bot is on another thread, and the one a switch is still going to", () => {
  fixture.chatWindows = true;
  fixture.bots = [research({ threadId: "deck", mainThreadId: "pricing" })];
  botMenu(false);
  flushSync(() => itemNamed(LABEL)!.click());
  expect(fixture.open).toHaveBeenLastCalledWith("openmausbot://thread/pricing?bot=research");
  // With the bot's conversations listed, its row opens the one the bot is on.
  botMenu(true);
  flushSync(() => itemNamed(LABEL)!.click());
  expect(fixture.open).toHaveBeenLastCalledWith("openmausbot://thread/deck?bot=research");
  fixture.open!.mockClear();
  fixture.bots = [research({ switchingTo: "deck" })];
  botMenu(true);
  flushSync(() => itemNamed(LABEL)!.click());
  expect(fixture.open).toHaveBeenCalledTimes(1);
  expect(fixture.open).toHaveBeenCalledWith("openmausbot://thread/deck?bot=research");
});

it("sees the bot on screen as its row does: selected, with the chats in sight", () => {
  fixture.chatWindows = true;
  // Simple mode: the bot is on a conversation its row is marked for, its main chat being another one.
  fixture.bots = [research({ threadId: "deck", mainThreadId: "pricing", tasks: [task("pricing", "Competitor pricing", 1), { ...task("deck", "Board deck", 2), unread: true }] })];
  fixture.selectedId = "research";
  const opened = () => { botMenu(false); fixture.open!.mockClear(); flushSync(() => itemNamed(LABEL)!.click()); return fixture.open!.mock.calls.at(-1)?.[0]; };
  // On screen, its row opens the main chat; with another view in sight the bot is off screen, and its row the marked one.
  expect(opened()).toBe("openmausbot://thread/pricing?bot=research");
  fixture.activeView = "files";
  expect(opened()).toBe("openmausbot://thread/deck?bot=research");
});

it("a browser, or an older app without the capability, offers no window even with a bridge", () => {
  botMenu(true);
  expect(itemNamed(LABEL)).toBeUndefined();
  fixture.chatWindows = true;
  vi.stubGlobal("ogb", undefined);
  botMenu(true);
  expect(itemNamed(LABEL)).toBeUndefined();
});

it("a bot on another place is this computer's page's to open only in the main window", () => {
  fixture.chatWindows = true;
  fixture.bots = [research({ id: "cloud:scout" })];
  flushSync(() => root.render(createElement(BotContextMenu, { menu: { botId: "cloud:scout", x: 10, y: 10 }, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn() })));
  expect(itemNamed(LABEL)).toBeUndefined();
});

it("a thread's menu opens that thread in a window of its own, and a view-only bot's thread can too", () => {
  const render = (bot: Bot) => flushSync(() => root.render(createElement(SidebarThreadLabels, { bot, selected: true, rowThreadId: "pricing", pendingQueued: {}, dispatch: vi.fn() })));
  fixture.chatWindows = false;
  render(research());
  const row = host.querySelector<HTMLElement>('[data-thread-label="deck"]')!;
  const ask = () => { const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 80 }); flushSync(() => { row.dispatchEvent(event); }); return event; };
  ask();
  expect(itemNamed(LABEL)).toBeUndefined();
  fixture.chatWindows = true;
  render(research({ yourAccess: "view" }));
  expect(ask().defaultPrevented).toBe(true);
  const item = itemNamed(LABEL)!;
  expect(item).toBeDefined();
  flushSync(() => item.click());
  expect(fixture.open).toHaveBeenCalledWith("openmausbot://thread/deck?bot=research");
});
