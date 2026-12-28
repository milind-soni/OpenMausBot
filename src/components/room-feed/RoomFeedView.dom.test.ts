// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Group, GroupTask } from "@/state/store";
import type { FeedThread } from "./use-room-threads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), threads: null as FeedThread[] | null }));
const state = { bots: [], config: {}, groups: [], error: null, notice: null, forkPanel: null };
vi.mock("@/state/api", async (original) => ({ ...(await original<typeof import("@/state/api")>()), api: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => fixture.dispatch, useStoreSelector: (select: (value: typeof state) => unknown) => select(state) }));
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ state: () => state }), useOptionalStoreRef: () => null }));
vi.mock("./use-room-threads", () => ({ useRoomThreads: () => ({ threads: fixture.threads, failed: false, retry: () => {} }) }));
vi.mock("./use-room-work", () => {
  const none = new Map(), work = { groupId: null, byThread: none, you: null };
  return { useRoomWork: () => work, useWorkStatuses: () => none };
});
vi.mock("./FeedComposer", () => ({ FeedComposer: ({ onPending, onStarted }: { onPending: (text: string) => void; onStarted: (id: string) => void }) =>
  createElement("div", null,
    createElement("button", { "data-start": "", onClick: () => onPending("New topic") }),
    createElement("button", { "data-started": "", onClick: () => onStarted("new") })) }));
vi.mock("../RoomHeader", () => ({ RoomHeader: () => null }));
vi.mock("../RoomBulletin", () => ({ RoomBulletin: () => null }));
vi.mock("../RoomPlan", () => ({ RoomPlan: () => null }));
vi.mock("../RoomChiefAbsent", () => ({ RoomChiefAbsent: () => null }));
vi.mock("../RoomHoldsBanner", () => ({ RoomHoldsBanner: () => null }));

const { RoomFeedView } = await import("./RoomFeedView");

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const task = (threadId: string, extra: Partial<GroupTask> = {}) => ({ threadId, title: threadId, createdAt: NOW - 7_200_000, ...extra }) as GroupTask;
const thread = (threadId: string, extra: Partial<GroupTask> = {}): FeedThread => ({
  task: task(threadId, extra),
  summary: { threadId, first: { speaker: { person: { name: "Ana" } }, text: `Start ${threadId}`, at: NOW - 7_200_000 }, replies: 57, lastReplyAt: NOW - 600_000, repliers: [] },
} as FeedThread);
const group = (tasks: GroupTask[]) => ({ id: "room", name: "Project room", memberIds: [], threadId: "main", tasks }) as unknown as Group;

let root: Root | null = null;
const render = (threads: FeedThread[]) => {
  fixture.threads = threads;
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(RoomFeedView, { group: group(threads.map((one) => one.task)) })));
};
const column = () => document.querySelector<HTMLElement>("[data-room-feed] .glass-scroller-content")!;
afterEach(() => { act(() => root?.unmount()); root = null; fixture.threads = null; document.body.innerHTML = ""; });

describe("a room's feed with few threads", () => {
  it("opens a title-only unread thread without inventing a speaker or attachment", () => {
    const empty = thread("draft", { title: "Work plan", unread: true, manualUnread: true });
    render([{ task: empty.task, unsaid: true, summary: { threadId: "draft", first: { text: "", at: NOW, speaker: { botId: "" } }, replies: 0, lastReplyAt: null, repliers: [] } }]);
    const row = document.querySelector('[data-feed-thread="draft"]')!;
    expect(row.querySelector("[data-feed-title]")?.textContent).toBe("Work plan");
    expect(row.querySelector("[data-feed-mark=unread]")).toBeTruthy();
    expect(row.querySelector(".chat-text")).toBeNull();
    const button = row.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toMatch(/^Work plan,/);
    act(() => button.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel", ownerId: "room", threadId: "draft" }));
  });

  it("filters in feed order and returns to all threads when the last pin goes away", () => {
    const threads = [thread("z", { pinned: true }), thread("middle"), thread("a", { pinned: true })];
    const visible = () => Array.from(document.querySelectorAll("[data-feed-thread]"), (el) => el.getAttribute("data-feed-thread"));
    render(threads);
    const toggle = document.querySelector<HTMLButtonElement>("[data-feed-pinned-toggle]")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(visible()).toEqual(["z", "a"]);
    act(() => toggle.click());
    expect(visible()).toEqual(["z", "middle", "a"]);
    act(() => toggle.click());
    render([thread("middle")]);
    expect(document.querySelector("[data-feed-pinned-toggle]")).toBeNull();
    expect(visible()).toEqual(["middle"]);
    render(threads);
    expect(visible()).toEqual(["z", "middle", "a"]);
  });

  it("shows a new pending thread even when the feed was filtered", () => {
    render([thread("first", { pinned: true }), thread("second")]);
    const toggle = document.querySelector<HTMLButtonElement>("[data-feed-pinned-toggle]")!;
    act(() => toggle.click());
    expect(column().textContent).not.toContain("Start second");
    act(() => document.querySelector<HTMLButtonElement>("[data-start]")!.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(column().textContent).toContain("Start second");
    expect(column().textContent).toContain("New topic");
  });

  it("reveals the started thread when Pinned was selected during the send", () => {
    const threads = [thread("first", { pinned: true }), thread("second")];
    render(threads);
    act(() => document.querySelector<HTMLButtonElement>("[data-start]")!.click());
    const toggle = document.querySelector<HTMLButtonElement>("[data-feed-pinned-toggle]")!;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    act(() => document.querySelector<HTMLButtonElement>("[data-started]")!.click());
    expect(column().textContent).toContain("New topic");
    render([...threads, thread("new")]);
    expect(column().textContent).toContain("Start new");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("starts its threads at the top, under the header, instead of under an empty block", () => {
    render([thread("t1"), thread("t2")]);
    expect(document.querySelectorAll("[data-feed-thread]")).toHaveLength(2);
    expect(column().classList).toContain("flex-col");
    expect(column().classList).not.toContain("justify-end");
  });

  it("keeps a thread closed by a bot folded at the top too", () => {
    render([thread("t1", { closedAt: NOW - 600_000, closedBy: { id: "maus", name: "MausBot" } } as Partial<GroupTask>)]);
    expect(document.querySelector("[data-feed-fold]")?.textContent).toBe("1 closed thread");
    expect(column().classList).not.toContain("justify-end");
  });

  it("centres the empty room's welcome: a heading and one line, above the composer", () => {
    render([]);
    const empty = column().querySelector("[data-feed-empty]");
    expect(empty?.querySelector("h2")?.textContent).toBe("No threads yet");
    expect(empty?.textContent).toContain("Write below to start one.");
    expect(empty?.classList).toContain("my-auto");
  });
});
