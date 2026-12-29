// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newChatThreadId } from "@/state/new-chat";
import { BotEditorStore, initialState, type Action, type Bot, type Group, type Task } from "@/state/store";
import { PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { canRenameAttentionThread, canRenameBotThread, canRenameGroupThread } from "./thread-rename";
import { renameMenuItem, ThreadContextMenu, type ContextMenuItem } from "./ThreadContextMenu";
import { AttentionThreadRows, SidebarBotActivity, type AttentionThread } from "./SidebarBotActivity";
import { SidebarRecentConversations } from "./SidebarRecentConversations";
import { FinishedThreads } from "./inbox/FinishedThreads";
import { PinnedThreads } from "./inbox/PinnedThreads";
import { MyWorkList } from "./inbox/MyWorkList";
import { UnfinishedJobs } from "./bot-panel/UnfinishedJobs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const setValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const rightClick = (el: Element, coords = { clientX: 40, clientY: 60 }) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...coords });
  act(() => { el.dispatchEvent(event); });
  return event;
};

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-thread-context-menu] [role="menuitem"]')].find((b) => b.textContent?.trim() === label);

const renameThroughMenu = (row: Element, nextTitle: string) => {
  const event = rightClick(row);
  expect(event.defaultPrevented).toBe(true);
  act(() => { menuItem("Rename")!.click(); });
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
  act(() => setValue(input, nextTitle));
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
};

const makeBot = (id: string, tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id, name: id, threadId: tasks[0]?.threadId ?? `${id}-main`, title: "", description: "", color: "green",
  unread: false, notifications: true, messages: [], modelSelection: { instanceId: "fake", model: "fake" }, tasks,
  ...extra,
});

const makeGroup = (id: string, tasks: NonNullable<Group["tasks"]>, extra: Partial<Group> = {}): Group => ({
  id, name: id, memberIds: [], defaultResponder: { kind: "auto" }, bulletin: "", unread: false,
  threadId: tasks[0]?.threadId ?? `${id}-main`, createdAt: 1, messages: [], tasks,
  ...extra,
});

const renderInStore = (child: ReactNode, { bots = [], groups = [], dispatch = vi.fn<(action: Action) => void>() }: { bots?: Bot[]; groups?: Group[]; dispatch?: ReturnType<typeof vi.fn<(action: Action) => void>> } = {}) => {
  act(() => root.render(createElement(BotEditorStore, {
    value: {
      state: { ...initialState, bots, groups },
      dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
    },
    children: child,
  })));
  return dispatch;
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("which threads can be renamed", () => {
  it("skips view/none access, shared chats, drafts, leaving tabs and routine runs on bot threads", () => {
    const task: Task = { threadId: "t1", title: "Notes", createdAt: 1 };
    expect(canRenameBotThread({}, task)).toBe(true);
    expect(canRenameBotThread({ yourAccess: "chat" }, task)).toBe(true);
    expect(canRenameBotThread({ yourAccess: "view" }, task)).toBe(false);
    expect(canRenameBotThread({ yourAccess: "none" }, task)).toBe(false);
    expect(canRenameBotThread({}, { ...task, threadId: "" })).toBe(false);
    expect(canRenameBotThread({}, { ...task, sharedChat: true })).toBe(false);
    expect(canRenameBotThread({}, { ...task, draft: true })).toBe(false);
    expect(canRenameBotThread({}, { ...task, leaving: true })).toBe(false);
    expect(canRenameBotThread({}, { ...task, routineRunId: "r1" })).toBe(false);
    expect(canRenameBotThread({}, { ...task, threadId: newChatThreadId("bot-1") })).toBe(false);
  });

  it("skips DM rooms, unsaved thread IDs and rooms with a view-only member", () => {
    const bots = [makeBot("a", []), makeBot("b", [], { yourAccess: "view" })];
    expect(canRenameGroupThread({ dm: false, memberIds: ["a"] }, bots, { threadId: "t1" })).toBe(true);
    expect(canRenameGroupThread({ dm: true, memberIds: ["a"] }, bots, { threadId: "t1" })).toBe(false);
    expect(canRenameGroupThread({ dm: false, memberIds: ["a"] }, bots, { threadId: "" })).toBe(false);
    expect(canRenameGroupThread({ dm: false, memberIds: ["a", "b"] }, bots, { threadId: "t1" })).toBe(false);
  });

  it("matches bot and room rules for attention rows", () => {
    const bots = [makeBot("a", []), makeBot("viewer", [], { yourAccess: "view" })];
    const groups = [makeGroup("room", [], { memberIds: ["a"] }), makeGroup("dm", [], { dm: true, memberIds: ["a"] })];
    const botEntry: AttentionThread = { kind: "bot", botId: "a", botName: "A", task: { threadId: "t1", title: "T", createdAt: 1, queued: false } };
    const viewEntry: AttentionThread = { kind: "bot", botId: "viewer", botName: "V", task: { threadId: "t2", title: "T", createdAt: 1, queued: false } };
    const roomEntry: AttentionThread = { kind: "group", groupId: "room", groupName: "R", groupThreadId: "g1", task: { threadId: "g1", title: "T", createdAt: 1, queued: false } };
    const dmEntry: AttentionThread = { kind: "group", groupId: "dm", groupName: "D", groupThreadId: "d1", task: { threadId: "d1", title: "T", createdAt: 1, queued: false } };
    expect(canRenameAttentionThread(botEntry, bots, groups)).toBe(true);
    expect(canRenameAttentionThread(viewEntry, bots, groups)).toBe(false);
    expect(canRenameAttentionThread(roomEntry, bots, groups)).toBe(true);
    expect(canRenameAttentionThread(dmEntry, bots, groups)).toBe(false);
  });
});

describe("ThreadContextMenu", () => {
  it("focuses the first item, moves with arrows and typeahead, and returns focus on Escape", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const items: ContextMenuItem[] = [renameMenuItem(vi.fn()), { key: "hide", label: "Hide", onSelect: vi.fn() }];
    act(() => root.render(createElement(ThreadContextMenu, {
      menu: { left: 50, top: 60, keyboard: true, returnTo: opener }, label: "Actions for Notes", items, onClose,
    })));
    const menu = document.querySelector<HTMLElement>('[data-thread-context-menu][role="menu"]')!;
    expect(menu).not.toBeNull();
    expect(menu.getAttribute("data-look")).toBe("menu");
    expect(document.activeElement?.textContent).toBe("Rename");

    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(document.activeElement?.textContent).toBe("Hide");
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true })); });
    expect(document.activeElement?.textContent).toBe("Rename");
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); });
    expect(document.activeElement?.textContent).toBe("Hide");
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })); });
    expect(document.activeElement?.textContent).toBe("Rename");

    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on an outside press without moving focus", () => {
    const opener = document.createElement("button");
    const outside = document.createElement("button");
    document.body.append(opener, outside);
    const onClose = vi.fn();
    act(() => root.render(createElement(ThreadContextMenu, {
      menu: { left: 50, top: 60, keyboard: false, returnTo: opener },
      label: "Actions", items: [renameMenuItem(vi.fn())], onClose,
    })));
    act(() => { outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(opener);
  });

  it("runs the chosen item and closes on click", () => {
    const onClose = vi.fn();
    const onRename = vi.fn();
    act(() => root.render(createElement(ThreadContextMenu, {
      menu: { left: 50, top: 60, keyboard: false }, label: "Actions", items: [renameMenuItem(onRename)], onClose,
    })));
    act(() => { menuItem("Rename")!.click(); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onRename).toHaveBeenCalledOnce();
  });

  it("quietly restores focus to a pointer-opened trigger on Escape", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    const onClose = vi.fn();
    act(() => root.render(createElement(ThreadContextMenu, {
      menu: { left: 50, top: 60, keyboard: false, returnTo: opener },
      label: "Actions", items: [renameMenuItem(vi.fn())], onClose,
    })));
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
    expect(opener.hasAttribute("data-quiet-focus")).toBe(true);
  });

  it("ignores scroll on unrelated panels and closes when the trigger's own scroller moves", () => {
    const list = document.createElement("div");
    const opener = document.createElement("button");
    const sibling = document.createElement("div");
    list.append(opener);
    document.body.append(list, sibling);
    const onClose = vi.fn();
    act(() => root.render(createElement(ThreadContextMenu, {
      menu: { left: 50, top: 60, keyboard: false, returnTo: opener },
      label: "Actions", items: [renameMenuItem(vi.fn())], onClose,
    })));
    act(() => { sibling.dispatchEvent(new Event("scroll", { bubbles: false })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { list.dispatchEvent(new Event("scroll", { bubbles: false })); });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("conversation list context menus", () => {
  it("renames bot and room threads in SidebarRecentConversations while skipping DM rooms", () => {
    const bot = makeBot("atlas", [{ threadId: "t1", title: "Draft memo", createdAt: 1, updatedAt: 20 }]);
    const room = makeGroup("launch", [{ threadId: "g1", title: "Launch sync", createdAt: 1, updatedAt: 15 }], { memberIds: ["atlas"] });
    const dm = makeGroup("dm-1", [{ threadId: "d1", title: "Bot chat", createdAt: 1, updatedAt: 10 }], { dm: true, memberIds: ["atlas"] });
    const dispatch = renderInStore(createElement(SidebarRecentConversations, {
      bots: [bot], groups: [room, dm], routineRuns: [], viewerEmail: null, welcoming: null, selectedId: null, onOpen: vi.fn(),
    }), { bots: [bot], groups: [room, dm] });

    const dmEvent = rightClick(host.querySelector('[data-sidebar-recent-thread="d1"]')!);
    expect(dmEvent.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-thread-context-menu]")).toBeNull();

    renameThroughMenu(host.querySelector('[data-sidebar-recent-thread="t1"]')!, "Final memo");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Final memo" });

    dispatch.mockClear();
    renameThroughMenu(host.querySelector('[data-sidebar-recent-thread="g1"]')!, "Launch kickoff");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameGroupTask", groupId: "launch", threadId: "g1", title: "Launch kickoff" });
  });

  it("opens from Shift+F10 on a row and returns focus when Escape cancels rename", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    try {
      const dispatch = vi.fn();
      const bot = makeBot("atlas", [
        { threadId: "main", title: "Main", createdAt: 1 },
        { threadId: "side", title: "Side check", createdAt: 2, unread: true },
      ]);
      act(() => root.render(createElement(SidebarBotActivity, {
        bot, rowThreadId: "main", density: "comfortable", pendingQueued: {}, dispatch,
      })));
      const row = host.querySelector<HTMLButtonElement>('[data-sidebar-activity-row="side"]')!;
      row.focus();
      act(() => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })); });
      act(() => { menuItem("Rename")!.click(); });
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
      act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      act(() => { for (const frame of frames.splice(0)) frame(0); });
      expect(dispatch).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(host.querySelector('[data-sidebar-activity-row="side"]'));
    } finally {
      raf.mockRestore();
    }
  });

  it("renames collapsed SidebarBotActivity rows when not icon-only", () => {
    const dispatch = vi.fn();
    const bot = makeBot("atlas", [
      { threadId: "main", title: "Main", createdAt: 1 },
      { threadId: "side", title: "Side check", createdAt: 2, unread: true },
    ]);
    act(() => root.render(createElement(SidebarBotActivity, {
      bot, rowThreadId: "main", density: "comfortable", pendingQueued: {}, dispatch,
    })));
    renameThroughMenu(host.querySelector('[data-sidebar-activity-row="side"]')!, "Updated side check");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "side", title: "Updated side check" });

    act(() => root.render(createElement(SidebarBotActivity, {
      bot, rowThreadId: "main", density: "icons", pendingQueued: {}, dispatch,
    })));
    expect(rightClick(host.querySelector('[data-sidebar-activity-row="side"]')!).defaultPrevented).toBe(false);
  });

  it("offers Rename and Unpin on PinnedThreads", () => {
    const bot = makeBot("atlas", [{ threadId: "t1", title: "Q3 report", createdAt: 1, updatedAt: 100, pinned: true }]);
    const entry: AttentionThread = { kind: "bot", botId: "atlas", botName: "Atlas", task: { ...bot.tasks![0]!, queued: false } };
    const onUnpin = vi.fn();
    const dispatch = renderInStore(
      createElement(PinnedThreads, { rows: [entry], faces: [], now: 200, onOpen: vi.fn(), onUnpin }),
      { bots: [bot] },
    );
    renameThroughMenu(host.querySelector("[data-pinned-row]")!, "Pinned Q4");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Pinned Q4" });

    rightClick(host.querySelector("[data-pinned-row]")!);
    act(() => { menuItem("Unpin")!.click(); });
    expect(onUnpin).toHaveBeenCalledWith(entry);
  });

  it("renames FinishedThreads, AttentionThreadRows and MyWorkList rows from their context menu", () => {
    const bot = makeBot("atlas", [{ threadId: "t1", title: "Q3 report", createdAt: 1, updatedAt: 100 }]);
    const entry: AttentionThread = { kind: "bot", botId: "atlas", botName: "Atlas", task: { ...bot.tasks![0]!, queued: false } };

    let dispatch = renderInStore(createElement(FinishedThreads, { rows: [entry], faces: [], now: 200, onOpen: vi.fn() }), { bots: [bot] });
    renameThroughMenu(host.querySelector("[data-inbox-finished] button")!, "Q4 report");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Q4 report" });

    dispatch = renderInStore(createElement(AttentionThreadRows, { entries: [entry], onJump: vi.fn() }), { bots: [bot] });
    renameThroughMenu(host.querySelector("button")!, "Active Q4");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Active Q4" });

    dispatch = renderInStore(createElement(MyWorkList, {
      items: [{ key: "k1", reason: "approval", title: "Q3 report", ownerLabel: "Atlas", entry, updatedAt: 100 }],
      faces: [], now: 200, departments: [], departmentFilter: "all", onDepartmentChange: vi.fn(), onOpen: vi.fn(),
    }), { bots: [bot] });
    renameThroughMenu(host.querySelector('[data-my-work-item="k1"] button')!, "Work Q4");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Work Q4" });
  });

  it("renames UnfinishedJobs rows from their context menu", () => {
    const bot = makeBot("atlas", [{ threadId: "t1", title: "Stopped job", createdAt: 1 }]);
    const stopped = { id: "s1", at: 1, role: "bot" as const, kind: "activity" as const, tool: { name: PERSON_STOPPED_TURN_NAME, ok: true } };
    const dispatch = renderInStore(
      createElement(UnfinishedJobs, { bot, tasks: bot.tasks!, recent: () => [stopped], select: vi.fn() }),
      { bots: [bot] },
    );
    renameThroughMenu(host.querySelector('[data-job-thread="t1"]')!, "Resumed job");
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "atlas", threadId: "t1", title: "Resumed job" });
  });
});
