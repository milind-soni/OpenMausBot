// @vitest-environment happy-dom
// A bot's conversations in the sidebar follow the order chosen in Sidebar view, and until another is chosen the newest
// by the time each row shows: a conversation that got something new is where its time says, not where its last finished
// reply left it. The choice is in the view menu only where conversations are listed.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot, type Task } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests } from "@/lib/sidebar-preferences";
import { DEFAULT_SIDEBAR_VIEW, SIDEBAR_VIEW_KEY, readSidebarView, setSidebarView } from "@/lib/sidebar-view";
import type { SidebarViewing } from "./SidebarViewMenu";

const listed = vi.hoisted(() => ({ threads: true }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));
vi.mock("@/lib/thread-preferences", async (original) => ({ ...await original<typeof import("@/lib/thread-preferences")>(), useShowThreads: () => listed.threads }));

const { BotThreadList, botRowProps } = await import("./Sidebar");
const { SidebarViewMenu } = await import("./SidebarViewMenu");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_700_000_000_000, HOUR = 3_600_000;
/** Made `made` hours ago, with something last happening in it `changed` hours ago. */
const thread = (threadId: string, made: number, changed = made, extra: Partial<Task> = {}): Task =>
  ({ threadId, title: threadId, createdAt: NOW - made * HOUR, updatedAt: NOW - changed * HOUR, ...extra }) as Task;
// "asked" is an old conversation that got a question 10 hours ago, which never moved it: it used to sit below "fresh".
const bot: Bot = {
  id: "maus", threadId: "main", mainThreadId: "main", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [thread("main", 60), thread("older-reply", 50), thread("answered", 40, 20, { unread: true }), thread("kept", 45, 45, { pinned: true }), thread("asked", 55, 10), thread("fresh", 35)],
};

let host: HTMLElement;
let root: Root;
const render = (element: ReactElement) => act(async () => { root.render(element); });
const threads = () => render(createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), bot, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }));
const rowIds = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-thread-row]")].map((row) => row.dataset.sidebarThreadRow);
const button = (text: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent?.includes(text)) ?? null;
const press = async (target: HTMLElement | null) => { expect(target).not.toBeNull(); await act(async () => { target!.click(); }); };
const viewing = (): SidebarViewing => ({ view: readSidebarView(), show: "all", setShow: vi.fn(), filtering: false, narrowed: "", bots: <T,>(list: readonly T[]): T[] => [...list], rooms: <T,>(list: readonly T[]): T[] => [...list] }) as unknown as SidebarViewing;
const menu = () => render(createElement(SidebarViewMenu, { viewing: viewing(), density: "comfortable", focus: false, phone: false, canHide: true, forced: false, unread: { open: false, toggle: vi.fn() }, sections: { interactive: false, foldAll: vi.fn() }, sectionIds: [], className: "", iconSize: 16 }));

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  localStorage.clear();
  setSidebarView(DEFAULT_SIDEBAR_VIEW);
  listed.threads = true;
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
});

describe("a bot's conversations in the sidebar", () => {
  it("are the newest by the time each row shows, under the main one and the pinned one", async () => {
    await threads();
    expect(rowIds()).toEqual(["main", "kept", "asked", "answered", "fresh", "older-reply"]);
  });

  it("are the newest made first when that is chosen", async () => {
    setSidebarView({ threads: "created" });
    await threads();
    expect(rowIds()).toEqual(["main", "kept", "fresh", "answered", "older-reply", "asked"]);
  });

  it("are the unread ones first when that is chosen, then the newest", async () => {
    setSidebarView({ threads: "unread" });
    await threads();
    expect(rowIds()).toEqual(["main", "kept", "answered", "asked", "fresh", "older-reply"]);
  });
});

describe("Sidebar view: Conversations", () => {
  it("says the order, offers the three, and keeps the one chosen", async () => {
    await menu();
    await press(host.querySelector("button"));
    expect(button("Conversations")?.textContent).toContain("Most recently active");
    await press(button("Conversations"));
    const choices = document.querySelector("[data-sidebar-popover-submenu]");
    expect(choices?.textContent).toContain("Newest created");
    expect(choices?.textContent).toContain("Unread first");
    await press(button("Unread first", choices ?? document));
    expect(readSidebarView().threads).toBe("unread");
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_KEY)!)).toMatchObject({ threads: "unread" });
  });

  it("is left out where no conversation is listed", async () => {
    listed.threads = false;
    await menu();
    await press(host.querySelector("button"));
    expect(button("Conversations")).toBeNull();
    expect(button("Sort by")).not.toBeNull();
  });
});
