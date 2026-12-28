// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, openThread, reducer, type AppState, type Bot } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests, SIDEBAR_COLLAPSED_FOLDERS_KEY } from "@/lib/sidebar-preferences";
import { sidebarState } from "./sidebar-state";
import { forgetHandledRevealForTests } from "./sidebar-folder-reveal";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "maus", threadId: "loose", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  projects: [{ id: "folder", name: "Taxes" }, { id: "other", name: "Trips" }],
  tasks: [
    { threadId: "loose", title: "Loose chat", createdAt: 100 },
    { threadId: "filed", title: "Filed chat", createdAt: 200, projectId: "folder" },
    { threadId: "trip", title: "Trip chat", createdAt: 300, projectId: "other" },
  ],
};
const inFolder: Bot = { ...bot, threadId: "filed" };

let host: HTMLElement;
let root: Root;
const render = async (candidate: Bot = bot, revealThread: AppState["revealThread"] = null) => act(async () => {
  root.render(createElement(BotThreadList, { ...botRowProps({ ...initialState, revealThread }, vi.fn(), candidate, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }));
});
const mount = async (candidate: Bot = bot, revealThread: AppState["revealThread"] = null) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(candidate, revealThread);
};
const unmount = async () => {
  await act(async () => { root.unmount(); });
  host.remove();
};
const remount = async (candidate: Bot = bot, revealThread: AppState["revealThread"] = null) => {
  await unmount();
  forgetSidebarCollapsedFoldersForTests(); // read it back from storage, as a reload would
  await mount(candidate, revealThread);
};
const click = async (label: string) => {
  const target = [...host.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label);
  expect(target, label).toBeTruthy();
  await act(async () => { target!.click(); });
};
const saved = () => JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_FOLDERS_KEY) ?? "[]");

beforeEach(() => {
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
  forgetHandledRevealForTests();
});
afterEach(() => { document.body.innerHTML = ""; });

describe("a bot's collapsed chat folders", () => {
  it("stay collapsed after the list mounts again (bot collapsed, reconnect, reload) until expanded", async () => {
    await mount();
    await click("Collapse Taxes threads");
    expect(host.textContent).not.toContain("Filed chat");

    await remount();
    expect(host.textContent).not.toContain("Filed chat");
    expect(host.textContent).toContain("Trip chat");
    expect(saved()).toEqual(["maus\nfolder"]);

    await click("Expand Taxes threads");
    await remount();
    expect(host.textContent).toContain("Filed chat");
    expect(saved()).toEqual([]);
    await unmount();
  });

  it("reveals a later folder move after a Recents switch", async () => {
    const refresh = async (candidate: Bot) => act(async () => {
      const state = { ...initialState, selectedId: bot.id, preserveFolderFor: "filed" };
      root.render(createElement(BotThreadList, botRowProps(sidebarState(state), vi.fn(), candidate, { density: "comfortable", query: "", onMenu: vi.fn() })));
    });
    await mount();
    await click("Collapse Taxes threads");
    await click("Collapse Trips threads");
    await refresh(inFolder);
    expect(host.textContent).not.toContain("Filed chat");
    const tasks = inFolder.tasks!.map(task => task.threadId === "filed" ? { ...task, projectId: "other" } : task);
    await refresh({ ...inFolder, tasks });
    expect(host.textContent).toContain("Filed chat");
    expect(saved()).toEqual(["maus\nfolder"]);
    await unmount();
  });

  it("keeps a folder collapsed through a Recents switch until an explicit jump", async () => {
    let state: AppState = { ...initialState, bots: [bot], selectedId: bot.id };
    const dispatch = (action: Parameters<typeof reducer>[1]) => { state = reducer(state, action); };
    const refresh = async () => act(async () => {
      root.render(createElement(BotThreadList, botRowProps(sidebarState(state), dispatch, state.bots[0]!, { density: "comfortable", query: "", onMenu: vi.fn() })));
    });
    await mount();
    await click("Collapse Taxes threads");
    const target = { botId: bot.id, threadId: "filed" };
    openThread(dispatch, target, state, true, "preserve");
    await refresh();
    expect(state.bots[0]?.switchingTo).toBe("filed");
    expect(saved()).toEqual(["maus\nfolder"]);
    dispatch({ type: "taskSwitched", bot: inFolder });
    await refresh();
    expect(state.bots[0]?.threadId).toBe("filed");
    expect(saved()).toEqual(["maus\nfolder"]);
    expect(host.textContent).not.toContain("Filed chat");
    openThread(dispatch, target, state, true);
    await refresh();
    expect(host.textContent).toContain("Filed chat");
    expect(saved()).toEqual([]);
    await unmount();
  });

  it("reopens a collapsed folder on a notification after visiting the same chat from Recents", async () => {
    let state: AppState = { ...initialState, bots: [inFolder], selectedId: inFolder.id };
    const open = async (sidebar: "reveal" | "preserve") => {
      openThread((action) => { state = reducer(state, action); }, { botId: inFolder.id, threadId: "filed" }, state, true, sidebar);
      await render(inFolder, state.revealThread);
    };
    await mount(inFolder);
    await open("reveal");
    await open("preserve");
    await click("Collapse Taxes threads");
    expect(host.textContent).not.toContain("Filed chat");
    await open("reveal");
    expect(host.textContent).toContain("Filed chat");
    await unmount();
  });

  it("keeps the open chat's folder collapsed on a remount, but opens it when the person jumps or moves to a chat there", async () => {
    await mount(inFolder);
    await click("Collapse Taxes threads");
    await remount(inFolder);
    expect(host.textContent).not.toContain("Filed chat");

    await render(inFolder, { threadId: "filed", nonce: 1 });
    expect(host.textContent).toContain("Filed chat");

    await click("Collapse Taxes threads");
    await remount(inFolder, { threadId: "filed", nonce: 1 }); // the same jump, still in the app state
    expect(host.textContent).not.toContain("Filed chat");

    await render(bot);
    expect(host.textContent).not.toContain("Filed chat");
    await render(inFolder);
    expect(host.textContent).toContain("Filed chat");
    await unmount();
  });
});
