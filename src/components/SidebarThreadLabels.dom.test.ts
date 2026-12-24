// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Task } from "@/state/store";
import { setThreadsUnfolded } from "@/lib/thread-fold-preferences";
import { setShowThreads } from "@/lib/thread-preferences";
import { SidebarThreadLabels, ThreadFoldChevron } from "./SidebarThreadLabels";

const now = Date.now();
const task = (threadId: string, title: string, hoursAgo: number, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: now - hoursAgo * 3_600_000, updatedAt: now - hoursAgo * 3_600_000, ...extra });
const research = (extra: Partial<Bot> = {}): Bot => ({
  id: "research", threadId: "pricing", name: "Research", title: "", description: "", notifications: true, color: "green",
  unread: false, modelSelection: { instanceId: "fake", model: "fake" }, messages: [],
  tasks: [task("pricing", "Competitor pricing", 1), task("home", "A long title for the conversation this bot always comes back to", 2), task("deck", "Board deck", 3)],
  ...extra,
});

let host: HTMLDivElement;
let root: Root;
const render = (bot: Bot) => flushSync(() => root.render(createElement(SidebarThreadLabels, { bot, selected: true, rowThreadId: bot.threadId, pendingQueued: {}, dispatch: vi.fn() })));
const marked = () => [...host.querySelectorAll("[data-main-thread-mark]")].map((mark) => mark.closest("[data-thread-label]")?.getAttribute("data-thread-label"));

beforeEach(() => {
  localStorage.clear();
  setThreadsUnfolded("research", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("a bot's threads unfolded under its row in Simple mode", () => {
  it("marks the bot's main thread, and no other row, with a mark a long title cannot push out", () => {
    render(research({ mainThreadId: "home" }));
    expect(marked()).toEqual(["home"]);
    const mark = host.querySelector("[data-main-thread-mark]")!;
    expect([mark.getAttribute("role"), mark.getAttribute("aria-label"), mark.textContent]).toEqual(["img", "Main thread", "Main"]);
    expect(mark.className).toContain("shrink-0");
    render(research({ mainThreadId: "deck" }));
    expect(marked()).toEqual(["deck"]);
    render(research());
    expect(marked()).toEqual([]);
  });

  it("offers Rename and Hide on right-click and skips view-only bots", () => {
    const typeValue = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      flushSync(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const dispatch = vi.fn();
    flushSync(() => root.render(createElement(SidebarThreadLabels, { bot: research({ mainThreadId: "home" }), selected: true, rowThreadId: "pricing", pendingQueued: {}, dispatch })));
    const row = host.querySelector<HTMLElement>('[data-thread-label="deck"]')!;
    const ctx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 80 });
    flushSync(() => { row.dispatchEvent(ctx); });
    expect(ctx.defaultPrevented).toBe(true);
    const items = [...document.querySelectorAll<HTMLButtonElement>('[data-thread-context-menu] [role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(["Rename", "Hide"]);
    flushSync(() => { items[0]!.click(); });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
    typeValue(input, "Q4 deck");
    flushSync(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "research", threadId: "deck", title: "Q4 deck" });

    flushSync(() => root.render(createElement(SidebarThreadLabels, { bot: research({ yourAccess: "view" }), selected: true, rowThreadId: "pricing", pendingQueued: {}, dispatch })));
    const viewCtx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    flushSync(() => { host.querySelector<HTMLElement>('[data-thread-label="deck"]')!.dispatchEvent(viewCtx); });
    expect(viewCtx.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-thread-context-menu]")).toBeNull();
  });
});

describe("threads in the sidebar, turned on while the app is on Simple", () => {
  const labels = () => [...host.querySelectorAll("[data-thread-label]")].map((row) => row.getAttribute("data-thread-label"));
  const chevron = (bot: Bot) => flushSync(() => root.render(createElement(ThreadFoldChevron, { bot, dispatch: vi.fn() })));

  it("lists every bot's threads under its row, with New thread where the fold was, and folds back only when turned off", () => {
    setThreadsUnfolded("research", false);
    render(research());
    expect(labels()).toEqual([]);
    chevron(research());
    expect(host.querySelector("[data-bot-threads-fold]")).not.toBeNull();

    flushSync(() => setShowThreads(true));
    render(research());
    expect(labels()).toEqual(["pricing", "home", "deck"]);
    chevron(research());
    expect([host.querySelector("[data-bot-threads-fold]"), host.querySelector("[data-bot-new-thread]")?.getAttribute("data-bot-new-thread")]).toEqual([null, "research"]);

    flushSync(() => setShowThreads(false));
    render(research());
    expect(labels()).toEqual([]);
  });
});
