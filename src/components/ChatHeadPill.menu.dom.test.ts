// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Action, Bot, Task } from "@/state/store";

const dispatch = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => dispatch, useStoreSelector: (select: (state: unknown) => unknown) => select(store.state) }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

import { ChatHeadPill } from "./ChatHeadPill";
import { useThreadCycleKeys } from "./thread-cycle";
import { threadPrefetch } from "@/state/use-thread-prefetch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (threadId: string, title: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title, createdAt: at, lastThreadOrderAt: at, ...extra });
const pepper = (tasks: Task[], threadId: string): Bot => ({ id: "pepper", name: "Pepper", threadId, mainThreadId: "sales", tasks, messages: [] } as unknown as Bot);
const THREADS = [task("sales", "Weekly sales", 5, { busy: true }), task("launch", "Launch plan", 1, { pinned: true }), task("trip", "Berlin trip", 3)];

let root: Root | null = null;
const onToggle = vi.fn();
/** Simple mode's header pill, with the app's Ctrl+Tab keys listening as they do in the app. */
let onRename: ((name: string) => void) | undefined;
function Header({ bot, stacked = false }: { bot: Bot; stacked?: boolean }) {
  useThreadCycleKeys();
  return createElement(ChatHeadPill, { bot, avatar: {} as never, privacy: null, onToggle, switcher: true, onRename, stacked, allowPhoneHandoff: bot.messages.length > 0 });
}
const render = (bot: Bot, settingsOpen = false, stacked = false) => {
  store.state = { settingsOpen, pendingQueued: {}, bots: [bot], selectedId: bot.id, activeView: "chat", shortcutsOpen: false, newChat: null };
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(Header, { bot, stacked })));
};
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T & HTMLElement>(selector);
const trigger = () => q("[data-chathead-pill] [aria-haspopup=menu]")!;
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
const sent = () => dispatch.mock.calls.map(([action]) => action as Action);
const nextFrame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
const press = (key: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

beforeEach(() => { dispatch.mockClear(); onToggle.mockClear(); onRename = undefined; });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the pill's conversations menu", () => {
  it("keeps the profile and conversation buttons in the stacked phone identity", () => {
    render(pepper(THREADS, "sales"), false, true);
    expect(q("[data-chathead-stacked]")?.classList.contains("flex-col")).toBe(true);
    act(() => q("[data-chathead-avatar]")!.click());
    expect(onToggle).toHaveBeenCalledOnce();
    act(() => trigger().click());
    expect(rows()).toHaveLength(3);
  });

  it("offers handoff from a populated conversation in the simple desktop header", () => {
    const bot = pepper(THREADS, "launch");
    render({ ...bot, messages: [{ id: "sample", kind: "text", text: "Ready" } as Bot["messages"][number]] });
    act(() => trigger().click());
    expect(q('[data-menu-key="phone-handoff"]')?.textContent).toContain("Continue on my phone");
  });
  it("names the open thread beside the bot, and the bot's face opens its panel", () => {
    render(pepper(THREADS, "launch"));
    expect(q("[data-chathead-conversation]")?.textContent).toBe("Launch plan");
    act(() => q("[data-chathead-avatar]")!.click());
    expect(onToggle).toHaveBeenCalledOnce();
    expect(q("[role=menu]")).toBeNull();
  });

  it("opens on a click, never on hover, into a menu under the pill: pinned first, the open one checked", () => {
    render(pepper(THREADS, "launch"));
    act(() => { trigger().dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(q("[role=menu]")).toBeNull();
    act(() => trigger().click());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(q("[role=menu]")!.getAttribute("aria-label")).toBe("Conversations");
    expect(rows().map((row) => row.title)).toEqual(["Launch plan", "Weekly sales", "Berlin trip"]);
    expect(rows().map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(rows()[1]!.querySelector('[aria-label="Working"]')).not.toBeNull();
    expect(rows()[0]!.querySelector('[aria-label="Pinned"]')).not.toBeNull();
    expect(rows()[2]!.textContent).toMatch(/ago|yesterday|\//);
  });

  it("names a folder only beside its threads; threads outside a folder lead under Conversations", () => {
    const bot = pepper([
      task("sales", "Weekly sales", 5, { projectId: "work" }),
      task("launch", "Launch plan", 1, { pinned: true, projectId: "work" }),
      task("trip", "Berlin trip", 3, { projectId: "travel" }),
      task("loose", "Shopping", 2, { projectId: "deleted" }),
    ], "trip");
    bot.projects = [{ id: "travel", name: "Travel" }, { id: "work", name: "Work" }];
    render(bot);
    act(() => trigger().click());
    expect(rows().map((row) => [row.previousElementSibling?.textContent, row.title])).toEqual([
      ["Conversations", "Shopping"], ["Travel", "Berlin trip"], ["Work", "Launch plan"], [undefined, "Weekly sales"],
    ]);
    expect(document.body.textContent).not.toContain("No folder");
    const keys = [...document.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
    expect(keys.slice(-3), "Archive for the open thread, New conversation and About, after every folder").toEqual(["archive-thread", "new-thread", "about"]);
    act(() => rows()[0]!.click());
    expect(sent()).toEqual([{ type: "switchTask", botId: "pepper", threadId: "loose" }]);
  });

  it("keeps the plain list under one heading when no thread here is in a folder", () => {
    const bot = pepper(THREADS, "launch");
    bot.projects = [{ id: "travel", name: "Travel" }];
    render(bot);
    act(() => trigger().click());
    expect(rows().map((row) => row.title)).toEqual(["Launch plan", "Weekly sales", "Berlin trip"]);
    expect(rows().map((row) => row.previousElementSibling?.textContent)).toEqual(["Conversations", undefined, undefined]);
  });

  it("switches to a picked thread and closes; the open one only closes", () => {
    render(pepper(THREADS, "launch"));
    act(() => trigger().click());
    act(() => rows()[2]!.click());
    expect(sent()).toEqual([{ type: "switchTask", botId: "pepper", threadId: "trip" }]);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    act(() => trigger().click());
    act(() => rows()[0]!.click());
    expect(sent()).toHaveLength(1);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("opens from the keyboard on the open thread, moves with the arrows, and Escape hands focus back to the pill", async () => {
    render(pepper(THREADS, "trip"));
    act(() => trigger().focus());
    act(() => trigger().click());
    await nextFrame();
    expect(document.activeElement).toBe(rows()[2]);
    press("ArrowUp");
    expect(document.activeElement).toBe(rows()[1]);
    press("Home");
    expect(document.activeElement).toBe(rows()[0]);
    press("Escape");
    expect(q("[role=menu]")?.hasAttribute("inert") ?? true).toBe(true);
    expect(document.activeElement).toBe(trigger());
    expect(sent()).toEqual([]);
  });

  it("steps from the pill into a menu the mouse opened, at the open thread", () => {
    render(pepper(THREADS, "sales"));
    act(() => trigger().focus());
    act(() => { trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    expect(document.activeElement).toBe(trigger());
    press("ArrowDown");
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("stays in reach while the bot panel is open, the face pressed, and the menu still lands on the open thread", async () => {
    render(pepper(THREADS, "sales"), true);
    expect(q("[data-chathead-avatar]")!.getAttribute("aria-expanded")).toBe("true");
    expect(q("[inert]")).toBeNull();
    act(() => q("[data-chathead-avatar]")!.click());
    expect(onToggle).toHaveBeenCalledOnce();
    act(() => trigger().focus());
    act(() => trigger().click());
    await nextFrame();
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("starts a new thread from the menu's last row, which a view-only person does not get", () => {
    render(pepper(THREADS, "launch"));
    act(() => trigger().click());
    const start = q('[data-menu-key="new-thread"]')!;
    expect(start.textContent).toContain("New conversation");
    act(() => start.click());
    expect(sent()).toEqual([{ type: "newTask", botId: "pepper" }]);
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
    render({ ...pepper(THREADS, "launch"), yourAccess: "view" } as Bot);
    act(() => trigger().click());
    expect(q('[data-menu-key="new-thread"]')).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it("hides the focus ring after a pointer opens it, and shows it again once a key moves focus", () => {
    render(pepper(THREADS, "launch"));
    const pill = () => q("[data-chathead-pill]")!;
    act(() => { trigger().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    act(() => trigger().click());
    expect(pill().hasAttribute("data-pointer-used")).toBe(true);
    act(() => rows()[1]!.focus());
    press("a");
    press("Shift");
    expect(pill().hasAttribute("data-pointer-used")).toBe(true);
    press("ArrowDown");
    expect(pill().hasAttribute("data-pointer-used")).toBe(false);
    expect(document.activeElement).toBe(rows()[2]);
  });

  it("shows for a bot whose second open thread another bot opened, beside its main thread", () => {
    const lead = { botId: "lead", name: "Lead", at: 1 };
    render(pepper([task("sales", "Weekly sales", 5), task("brief", "Launch brief", 3, { openedBy: lead })], "sales"));
    act(() => trigger().click());
    expect(rows().map((row) => row.title)).toEqual(["Weekly sales", "Launch brief"]);
  });

  it("Ctrl+Tab walks the threads in the order the menu lists them, wrapping", () => {
    const helper = task("brief", "Launch brief", 4, { openedBy: { botId: "lead", name: "Lead", at: 1 } });
    const threads = [...THREADS, helper];
    render(pepper(threads, "launch"));
    act(() => trigger().click());
    const order = rows().map((row) => row.dataset.menuKey!.replace("thread:", ""));
    expect(order).toEqual(["launch", "sales", "brief", "trip"]);
    press("Escape");
    const visited: string[] = [];
    let open = order[0]!;
    for (let step = 0; step < order.length; step += 1) {
      act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true, cancelable: true })); });
      const action = sent().at(-1) as Extract<Action, { type: "switchTask" }>;
      open = action.threadId;
      visited.push(open);
      render(pepper(threads, open));
    }
    expect(visited).toEqual([...order.slice(1), order[0]]);
  });

  it("lets the menu button shrink inside the pill down to the face, three letters and the chevron; tooltips keep both names", () => {
    render(pepper(THREADS, "launch"));
    const pill = q("[data-chathead-pill]")!;
    expect(q("[data-chathead-conversation]")!.title).toBe("Launch plan");
    expect(q('[data-chathead-pill] span[title="Pepper"]')).not.toBeNull();
    expect(pill.className.split(" ")).toEqual(expect.arrayContaining(["min-w-[calc(77px+3ch)]", "[&>div]:min-w-0", "[&>div]:flex"]));
    expect(trigger().className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-full"]));
  });

  it("archives the open thread from the menu, goes back to the main thread, and Undo brings it back", () => {
    vi.spyOn(Date, "now").mockReturnValue(1234);
    render(pepper(THREADS, "trip"));
    act(() => trigger().click());
    const keys = [...document.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
    expect(keys.slice(-3), "New conversation, then About, stay the last rows").toEqual(["archive-thread", "new-thread", "about"]);
    act(() => q('[data-menu-key="archive-thread"]')!.click());
    expect(sent()).toEqual([
      { type: "switchTask", botId: "pepper", threadId: "sales" },
      { type: "updateTask", botId: "pepper", threadId: "trip", patch: { archivedAt: 1234 } },
    ]);
    render(pepper([THREADS[0]!, task("trip", "Berlin trip", 3, { archivedAt: 1234 })], "sales"));
    expect(q("[data-chathead-conversation]"), "back on the main thread: only the bot's name").toBeNull();
    expect(document.body.textContent).toContain("Thread hidden");
    dispatch.mockClear();
    act(() => [...document.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click());
    expect(sent()).toEqual([
      { type: "updateTask", botId: "pepper", threadId: "trip", patch: { archivedAt: null } },
      { type: "switchTask", botId: "pepper", threadId: "trip" },
    ]);
    vi.restoreAllMocks();
  });

  it("offers no Archive on the main thread, a thread at work, or to a view-only person", () => {
    for (const [bot, why] of [
      [pepper(THREADS, "sales"), "the main thread"],
      [pepper([THREADS[0]!, THREADS[1]!, task("trip", "Berlin trip", 3, { busy: true })], "trip"), "a thread at work"],
      [{ ...pepper(THREADS, "trip"), yourAccess: "view" } as Bot, "view only"],
    ] as const) {
      render(bot);
      act(() => trigger().click());
      expect(q('[data-menu-key="archive-thread"]'), why).toBeNull();
      act(() => root?.unmount()); root = null; document.body.innerHTML = "";
    }
  });

  it("pins the open thread from the menu, and unpins it once pinned", () => {
    render(pepper(THREADS, "trip"));
    act(() => trigger().click());
    expect(q('[data-menu-key="pin-thread"]')!.textContent).toBe("Pin thread");
    act(() => q('[data-menu-key="pin-thread"]')!.click());
    expect(sent()).toEqual([{ type: "updateTask", botId: "pepper", threadId: "trip", patch: { pinned: true } }]);
    act(() => root?.unmount()); root = null; document.body.innerHTML = ""; dispatch.mockClear();
    render(pepper(THREADS, "launch"));
    act(() => trigger().click());
    expect(q('[data-menu-key="pin-thread"]')!.textContent).toBe("Unpin thread");
    act(() => q('[data-menu-key="pin-thread"]')!.click());
    expect(sent()).toEqual([{ type: "updateTask", botId: "pepper", threadId: "launch", patch: { pinned: false } }]);
  });

  it("offers no Pin on a blank new chat, or to a view-only person", () => {
    for (const [bot, why] of [
      [pepper(THREADS, "new-chat-1"), "a blank new chat"],
      [{ ...pepper(THREADS, "trip"), yourAccess: "view" } as Bot, "view only"],
    ] as const) {
      render(bot);
      act(() => trigger().click());
      expect(q('[data-menu-key="pin-thread"]'), why).toBeNull();
      act(() => root?.unmount()); root = null; document.body.innerHTML = "";
    }
  });

  it("keeps the menu for a bot with one thread: that thread, Pin, New conversation and About", () => {
    render(pepper([task("sales", "Weekly sales", 5)], "sales"));
    expect(q("[data-chathead-conversation]")).toBeNull();
    act(() => trigger().click());
    expect([...document.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"))).toEqual(["thread:sales", "pin-thread", "new-thread", "about"]);
    act(() => q('[data-menu-key="about"]')!.click());
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("reads a thread ahead while it is pointed at or focused in the menu, as the sidebar does, and never on a touch", () => {
    const intend = vi.spyOn(threadPrefetch, "intend").mockImplementation(() => undefined);
    const leave = vi.spyOn(threadPrefetch, "leave").mockImplementation(() => undefined);
    render(pepper(THREADS, "launch"));
    act(() => trigger().click());
    const trip = rows().find((row) => row.title === "Berlin trip")!;
    const point = (type: string, pointerType: string) => act(() => { trip.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType })); });
    point("pointerover", "touch");
    expect(intend).not.toHaveBeenCalledWith("pepper", "trip");
    point("pointerout", "touch");
    point("pointerover", "mouse");
    expect(intend).toHaveBeenCalledWith("pepper", "trip");
    point("pointerout", "mouse");
    expect(leave).toHaveBeenLastCalledWith("trip");
    intend.mockClear();
    act(() => trip.focus());
    expect(intend).toHaveBeenCalledWith("pepper", "trip");
    intend.mockRestore();
    leave.mockRestore();
  });

  it("renames the bot in place from the pencil beside the pill (Advanced), then gives the menu back", () => {
    onRename = vi.fn();
    render(pepper(THREADS, "launch"));
    const pencil = () => q<HTMLButtonElement>("[data-chathead-rename]");
    expect(pencil()!.getAttribute("aria-label")).toBe("Rename Pepper");
    expect(q("[data-chathead-pill]")!.contains(pencil())).toBe(false);
    // Started with the menu open: the field takes the menu button's place, so the menu goes with it.
    act(() => trigger().click());
    expect(q("[role=menu]")).not.toBeNull();
    act(() => pencil()!.click());
    const field = q<HTMLInputElement>("[data-chathead-pill] input")!;
    expect(field.value).toBe("Pepper");
    expect(document.activeElement).toBe(field);
    expect(q("[data-chathead-pill] [aria-haspopup=menu]")).toBeNull();
    expect(pencil(), "no pencil while the name is a field").toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Peppa");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(onRename).toHaveBeenCalledWith("Peppa");
    expect(q("[data-chathead-pill] input")).toBeNull();
    expect(trigger()).not.toBeNull();
    expect(pencil()).not.toBeNull();
    // Escape keeps the name.
    act(() => pencil()!.click());
    act(() => { q("[data-chathead-pill] input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onRename).toHaveBeenCalledOnce();
    expect(q("[data-chathead-pill] input")).toBeNull();
  });
});
