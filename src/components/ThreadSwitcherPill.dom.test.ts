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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (threadId: string, title: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title, createdAt: at, lastThreadOrderAt: at, ...extra });
const pepper = (tasks: Task[], threadId: string): Bot => ({ id: "pepper", name: "Pepper", threadId, mainThreadId: "sales", tasks, messages: [] } as unknown as Bot);
const THREADS = [task("sales", "Weekly sales", 5, { busy: true }), task("launch", "Launch plan", 1, { pinned: true }), task("trip", "Berlin trip", 3)];

let root: Root | null = null;
const onToggle = vi.fn();
/** Simple mode's header pill, with the app's Ctrl+Tab keys listening as they do in the app. */
function Header({ bot }: { bot: Bot }) {
  useThreadCycleKeys();
  return createElement(ChatHeadPill, { bot, avatar: {} as never, privacy: null, onToggle, switcher: true });
}
const render = (bot: Bot) => {
  store.state = { settingsOpen: false, pendingQueued: {}, bots: [bot], selectedId: bot.id, activeView: "chat", shortcutsOpen: false, newChat: null };
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(Header, { bot })));
};
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T & HTMLElement>(selector);
const chips = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
const sent = () => dispatch.mock.calls.map(([action]) => action as Action);

beforeEach(() => { dispatch.mockClear(); onToggle.mockClear(); });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the pill's thread switcher", () => {
  it("names the open thread beside the bot, and the bot's name still opens its panel", () => {
    render(pepper(THREADS, "launch"));
    expect(q("[data-chathead-conversation]")?.textContent).toBe("Launch plan");
    act(() => q("[data-chathead-pill]")!.click());
    expect(onToggle).toHaveBeenCalledOnce();
    expect(q("[role=listbox]")).toBeNull();
  });

  it("opens on a click, never on hover, into the threads: pinned first, the open one selected", () => {
    render(pepper(THREADS, "launch"));
    act(() => { q("[data-chathead-threads]")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(q("[role=listbox]")).toBeNull();
    act(() => q("[data-chathead-threads]")!.click());
    expect(chips().map((chip) => chip.textContent)).toEqual(["Launch plan", "Weekly sales", "Berlin trip"]);
    expect(chips()[0].getAttribute("aria-selected")).toBe("true");
    expect(chips()[1].querySelector('[aria-label="Working"]')).not.toBeNull();
    expect(chips()[0].querySelector('[aria-label="Pinned"]')).not.toBeNull();
  });

  it("switches to a picked thread and folds back", () => {
    render(pepper(THREADS, "launch"));
    act(() => q("[data-chathead-threads]")!.click());
    act(() => chips()[2].click());
    expect(sent()).toEqual([{ type: "switchTask", botId: "pepper", threadId: "trip" }]);
    expect(q("[role=listbox]")).toBeNull();
  });

  it("moves between threads with the arrow keys, and folds back on Escape", () => {
    render(pepper(THREADS, "launch"));
    act(() => q("[data-chathead-threads]")!.click());
    act(() => chips()[0].focus());
    act(() => { chips()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.activeElement).toBe(chips()[1]);
    act(() => { chips()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(q("[role=listbox]")).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("hides the focus ring after a pointer opens it, and shows it again once a key moves focus", () => {
    render(pepper(THREADS, "launch"));
    const pill = () => q("[data-chathead-switch]")!;
    const press = (key: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    act(() => { q("[data-chathead-threads]")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    act(() => q("[data-chathead-threads]")!.click());
    expect(pill().hasAttribute("data-pointer-used")).toBe(true);
    expect(document.activeElement).toBe(chips()[0]);
    press("a");
    press("Shift");
    expect(pill().hasAttribute("data-pointer-used")).toBe(true);
    press("ArrowRight");
    expect(pill().hasAttribute("data-pointer-used")).toBe(false);
    expect(document.activeElement).toBe(chips()[1]);
  });

  it("keeps the focus ring for the keyboard, and hands focus back to the pill on Escape", async () => {
    render(pepper(THREADS, "launch"));
    act(() => q("[data-chathead-threads]")!.focus());
    act(() => { q("[data-chathead-threads]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    act(() => q("[data-chathead-threads]")!.click());
    expect(q("[data-chathead-switch]")!.hasAttribute("data-pointer-used")).toBe(false);
    expect(document.activeElement).toBe(chips()[0]);
    act(() => { chips()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(document.activeElement).toBe(q("[data-chathead-threads]"));
    expect(q("[data-chathead-switch]")!.hasAttribute("data-pointer-used")).toBe(false);
  });

  it("starts a new thread from its plus", () => {
    render(pepper(THREADS, "launch"));
    act(() => q("[data-chathead-threads]")!.click());
    act(() => q("[data-thread-chip-new]")!.click());
    expect(sent()).toEqual([{ type: "newTask", botId: "pepper" }]);
  });

  it("shows for a bot whose second open thread another bot opened, beside its main thread", () => {
    const lead = { botId: "lead", name: "Lead", at: 1 };
    render(pepper([task("sales", "Weekly sales", 5), task("brief", "Launch brief", 3, { openedBy: lead })], "sales"));
    act(() => q("[data-chathead-threads]")!.click());
    expect(chips().map((chip) => chip.textContent)).toEqual(["Weekly sales", "Launch brief"]);
  });

  it("Ctrl+Tab walks the threads in the order the pill lists them, wrapping", () => {
    const helper = task("brief", "Launch brief", 4, { openedBy: { botId: "lead", name: "Lead", at: 1 } });
    const threads = [...THREADS, helper];
    render(pepper(threads, "launch"));
    act(() => q("[data-chathead-threads]")!.click());
    const order = chips().map((chip) => chip.dataset.threadChip!);
    expect(order).toEqual(["launch", "sales", "brief", "trip"]);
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

  it("stays the plain pill for a bot with one thread", () => {
    render(pepper([task("sales", "Weekly sales", 5)], "sales"));
    expect(q("[data-chathead-threads]")).toBeNull();
    expect(q("[data-chathead-switch]")).toBeNull();
    expect(q("[data-chathead-pill]")).not.toBeNull();
  });
});
