// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkStatus } from "@/lib/room-work";
import { sameFeedBots } from "./feed-rows";
import type { Bot, Group, GroupTask } from "@/state/store";
import type { FeedThread } from "./use-room-threads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), threads: [] as FeedThread[], state: { bots: [] as Bot[], groups: [], forkPanel: null, error: null, notice: null, config: { profile: { name: "Sam" } } } }));
vi.mock("@/state/api", async (original) => ({ ...(await original<typeof import("@/state/api")>()), api: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => fixture.dispatch, useStoreSelector: (select: (s: typeof fixture.state) => unknown) => select(fixture.state) }));
vi.mock("./use-room-threads", () => ({ useRoomThreads: () => ({ threads: fixture.threads, failed: false, retry: vi.fn() }) }));
const { RoomTopicsDrawer } = await import("./RoomTopicsDrawer");

const at = Date.UTC(2026, 10, 27);
const thread = (threadId: string, extra: Partial<GroupTask> = {}, minutes = 0): FeedThread => ({
  task: { threadId, title: threadId, createdAt: at + minutes * 60_000, ...extra },
  summary: { threadId, first: { speaker: { person: { name: "Ana" } }, text: `Start ${threadId}`, at: at + minutes * 60_000 }, replies: 0, lastReplyAt: null, repliers: [] },
} as FeedThread);

it("updates the feed and drawer after an approval clears", () => {
  const waiting = { id: "a", activity: "waiting-on-you" } as Bot;
  expect(sameFeedBots([waiting], [{ ...waiting }])).toBe(true);
  expect(sameFeedBots([waiting], [{ ...waiting, activity: "idle" } as Bot])).toBe(false);
});

let root: Root | null = null;
const trigger = createRef<HTMLButtonElement>();
const render = (threads: FeedThread[], { selected = threads[0]?.task.threadId ?? "", work = new Map<string, WorkStatus>() } = {}) => {
  fixture.threads = threads;
  const group = { id: "room", name: "Project room", memberIds: [], threadId: "main", tasks: threads.map((one) => one.task),
    defaultResponder: { kind: "mentions" }, createdAt: at, messages: [], unread: false, bulletin: "" } as unknown as Group;
  const onPick = vi.fn(), onClose = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement("div", null,
    createElement("button", { ref: trigger, "data-thread-topics": "" }, "Topics"),
    createElement("textarea", { "data-outside": "" }),
    createElement(RoomTopicsDrawer, { group, work, selected, trigger, onPick, onClose }))));
  return { onPick, onClose };
};
const rows = () => [...document.querySelectorAll("#room-topics-drawer [data-feed-thread]")].map((row) => row.getAttribute("data-feed-thread"));
afterEach(() => { act(() => root?.unmount()); root = null; document.body.replaceChildren(); });

describe("the Topics drawer inside a room thread", () => {
  it("takes the focus and lists the room's threads newest first, marking the open one and each one's work status", () => {
    render([thread("old"), thread("mid", {}, 5), thread("new", {}, 10)], {
      selected: "mid", work: new Map([["new", { kind: "needs", label: "Needs Mira", someoneElse: true }]]) });
    expect(document.activeElement?.id).toBe("room-topics-drawer");
    expect(document.querySelector("#room-topics-drawer h2")?.textContent).toBe("Topics");
    expect(rows()).toEqual(["new", "mid", "old"]);
    expect(document.querySelector('[data-feed-thread="mid"] button')?.getAttribute("aria-current")).toBe("true");
    expect(document.querySelector('[data-feed-thread="new"] [data-feed-work="needs"]')?.textContent).toBe("Needs Mira");
    expect(document.querySelector('[data-feed-thread="old"] [data-feed-work]')).toBeNull();
    expect(document.querySelector('#room-topics-drawer button[aria-expanded]'), "rows carry no menu: the thread's header has it").toBeNull();
  });

  it("shows each thread's reply count, when the last came and only its last reply", () => {
    const busy = thread("busy");
    busy.summary.replies = 4;
    busy.summary.lastReplyAt = at + 60_000;
    busy.summary.repliers = [{ person: { name: "Ana" } }];
    busy.summary.latest = [
      { text: "Earlier reply", speaker: { person: { name: "Ana" } }, at: at + 30_000 },
      { text: "Newest reply", speaker: { person: { name: "Ana" } }, at: at + 60_000 },
    ];
    render([busy]);
    const row = document.querySelector('[data-feed-thread="busy"]')!;
    expect([...row.querySelectorAll("[data-feed-latest] li")].map((line) => line.lastElementChild?.textContent)).toEqual(["Ana Newest reply"]);
    expect(row.textContent).toContain("4 replies");
    expect(row.textContent).toContain("Last reply");
  });

  it("switches to the thread a row names", () => {
    const { onPick } = render([thread("a"), thread("b", {}, 5)], { selected: "a" });
    act(() => document.querySelector<HTMLButtonElement>('[data-feed-thread="b"] > button')!.click());
    expect(onPick).toHaveBeenCalledWith("b");
  });

  it("closes on Escape with the focus back on Topics, and on a click outside, but not on Topics itself", () => {
    const { onClose } = render([thread("a")]);
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenLastCalledWith(true);
    onClose.mockClear();
    act(() => { trigger.current!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { document.querySelector("#room-topics-drawer [data-feed-thread]")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { document.querySelector("[data-outside]")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(onClose).toHaveBeenLastCalledWith(false);
    act(() => document.querySelector<HTMLButtonElement>(`#room-topics-drawer button[aria-label="Close"]`)!.click());
    expect(onClose).toHaveBeenLastCalledWith(true);
  });

  it("leaves Escape to a field outside it", () => {
    const { onClose } = render([thread("a")]);
    act(() => { document.querySelector("[data-outside]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("folds a closed thread until asked, but never the one open", () => {
    const closed = { closedAt: at, closedBy: { id: "maus", name: "MausBot" } } as Partial<GroupTask>;
    render([thread("shut", closed), thread("open-shut", closed, 5), thread("live", {}, 10)], { selected: "open-shut" });
    expect(rows()).toEqual(["live", "open-shut"]);
    const fold = document.querySelector<HTMLButtonElement>("#room-topics-drawer [data-feed-fold]")!;
    expect(fold.textContent).toBe("1 closed thread");
    act(() => fold.click());
    expect(rows()).toEqual(["live", "open-shut", "shut"]);
  });

  it("renames a topic from its right-click menu without closing the drawer or showing a hover menu button", () => {
    fixture.dispatch.mockClear();
    const { onClose } = render([thread("a"), thread("b", {}, 5)], { selected: "a" });
    expect(document.querySelector('#room-topics-drawer button[aria-expanded]')).toBeNull();
    const rowButton = document.querySelector<HTMLButtonElement>('[data-feed-thread="b"] > button')!;
    const ctx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 120 });
    act(() => { rowButton.dispatchEvent(ctx); });
    expect(ctx.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    const rename = document.querySelector<HTMLButtonElement>('[data-thread-context-menu] [role="menuitem"]')!;
    expect(rename.textContent).toBe("Rename");
    act(() => { rename.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { rename.click(); });
    const input = document.querySelector<HTMLInputElement>('#room-topics-drawer input[aria-label="Rename thread"]')!;
    expect(input.value).toBe("b");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Budget review");
    act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "renameGroupTask", groupId: "room", threadId: "b", title: "Budget review" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
