// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Group, GroupTask } from "@/state/store";
import type { FeedItem } from "@/lib/room-thread-close";
import type { FeedRowData } from "./RoomFeedRow";
import type { FeedThread } from "./use-room-threads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ threads: null as FeedThread[] | null }));
const state = { bots: [], config: {}, groups: [], error: null, notice: null, forkPanel: null };
vi.mock("@/state/api", async (original) => ({ ...(await original<typeof import("@/state/api")>()), api: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => vi.fn(), useStoreSelector: (select: (value: typeof state) => unknown) => select(state) }));
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ state: () => state }), useOptionalStoreRef: () => null }));
vi.mock("./use-room-threads", () => ({ useRoomThreads: () => ({ threads: fixture.threads, failed: false, retry: () => {} }) }));
vi.mock("./use-room-work", () => {
  const none = new Map(), work = { groupId: null, byThread: none, you: null };
  return { useRoomWork: () => work, useWorkStatuses: () => none };
});
vi.mock("./FeedComposer", () => ({ FeedComposer: () => null }));
vi.mock("../RoomHeader", () => ({ RoomHeader: () => null }));
vi.mock("../RoomBulletin", () => ({ RoomBulletin: () => null }));
vi.mock("../RoomPlan", () => ({ RoomPlan: () => null }));
vi.mock("../RoomChiefAbsent", () => ({ RoomChiefAbsent: () => null }));
vi.mock("../RoomHoldsBanner", () => ({ RoomHoldsBanner: () => null }));

const { RoomFeedView } = await import("./RoomFeedView");
const { FEED_WINDOW_FIRST, FEED_WINDOW_STEP, feedWindowStart } = await import("./use-feed-window");

let viewPx = 800;
const ROW_PX = 100, NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const thread = (n: number, extra: Partial<GroupTask> = {}): FeedThread => ({
  task: { threadId: `t${n}`, title: `t${n}`, createdAt: NOW + n, ...extra } as GroupTask,
  summary: { threadId: `t${n}`, first: { speaker: { person: { name: "Ana" } }, text: `Start ${n}`, at: NOW + n }, replies: 1, lastReplyAt: NOW + n, repliers: [] },
} as FeedThread);
const threads = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => thread(from + i));

const rows = () => [...document.querySelectorAll<HTMLElement>("li[data-feed-thread]")];
const names = () => rows().map((row) => row.dataset.feedThread);
const scroller = () => document.querySelector<HTMLElement>("[data-room-feed] .glass-scroller")!;
let resized: Array<() => void> = [];
let paddingGrew: Array<() => void> = [];
let root: Root | null = null;
const render = (list: FeedThread[]) => {
  fixture.threads = list;
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const group = { id: "room", name: "Project room", memberIds: [], threadId: "main", tasks: list.map((one) => one.task) } as unknown as Group;
  act(() => root!.render(createElement(RoomFeedView, { group })));
  act(() => resized.forEach((run) => run()));
};
const scrollTo = (top: number) => act(() => {
  scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  scroller().scrollTop = top;
  scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
});

// happy-dom lays nothing out: every feed item is ROW_PX tall, in a view of viewPx.
beforeEach(() => {
  resized = [];
  paddingGrew = [];
  viewPx = 800;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly run: () => void) { resized.push(run); }
    observe(_: Element, options?: ResizeObserverOptions) { if (options?.box === "border-box") paddingGrew.push(this.run); }
    unobserve() {}
    disconnect() {}
  });
  const items = () => [...document.querySelectorAll("[data-room-feed] ol > li")];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this === scroller() ? viewPx : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this === scroller() ? Math.max(viewPx, items().length * ROW_PX) : 0; });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller()) return new DOMRect(0, 0, 600, viewPx);
    const index = items().indexOf(this);
    return index < 0 ? new DOMRect() : new DOMRect(0, index * ROW_PX - scroller().scrollTop, 600, ROW_PX);
  });
});
afterEach(() => { act(() => root?.unmount()); root = null; fixture.threads = null; document.body.innerHTML = ""; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a room's feed with many threads", () => {
  it("stays at its foot when only the space under it grows, as it does with the composer", () => {
    render(threads(1, 20));
    scroller().scrollTop = 0;
    act(() => paddingGrew.forEach((run) => run()));
    expect(scroller().scrollTop).toBe(scroller().scrollHeight);
  });
  it("draws every thread of a room that fits the first window", () => {
    render(threads(1, FEED_WINDOW_FIRST));
    expect(rows()).toHaveLength(FEED_WINDOW_FIRST);
  });

  it("opens with its newest threads only, however many it has", () => {
    render(threads(1, 500));
    expect(rows()).toHaveLength(FEED_WINDOW_FIRST);
    expect(names().at(-1)).toBe("t500");
  });

  it("draws older threads near the top and holds the row being read still", () => {
    render(threads(1, 200));
    scrollTo(500);
    expect(rows()).toHaveLength(FEED_WINDOW_FIRST + FEED_WINDOW_STEP);
    expect(names()[0]).toBe(`t${200 - FEED_WINDOW_FIRST - FEED_WINDOW_STEP + 1}`);
    const read = document.querySelector('[data-feed-thread="t166"]')!;
    expect(read.getBoundingClientRect().top).toBe(0);
  });

  it("fills a pane taller than the first rows, though its content box does not grow until they do", () => {
    viewPx = 7_500;
    render(threads(1, 200));
    expect(rows().length * ROW_PX).toBeGreaterThan(viewPx);
    expect(names().at(-1)).toBe("t200");
  });

  it("reaches the oldest thread", () => {
    render(threads(1, 200));
    for (let i = 0; i < 160 / FEED_WINDOW_STEP; i += 1) scrollTo(0);
    expect(names()[0]).toBe("t1");
    expect(rows()).toHaveLength(200);
  });

  it("keeps the rows drawn when a new thread comes in while reading up the feed", () => {
    render(threads(1, 200));
    scrollTo(500);
    const first = names()[0];
    render(threads(1, 201));
    expect(names()[0]).toBe(first);
    expect(names().at(-1)).toBe("t201");
  });

  it("leads to an unread thread older than the rows drawn, and draws it", () => {
    const list = threads(1, 200);
    list[9] = thread(10, { unread: true });
    render(list);
    expect(names()).not.toContain("t10");
    const landed: Array<string | undefined> = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      landed.push(this.dataset.feedThread);
      scroller().scrollTop += this.getBoundingClientRect().top;
    });
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Unread thread above"]')!.click());
    expect(landed).toEqual(["t10"]);
    expect(names()).toContain("t10");
    act(() => resized.forEach((run) => run()));
    const row = document.querySelector('[data-feed-thread="t10"]')!;
    expect(row.getBoundingClientRect().top, "the taller feed does not pull the reader back to its foot").toBe(0);
  });

  it("lands on the older thread the button pointed at, though one below is nearer once it is drawn", () => {
    const list = threads(1, 200);
    list[9] = thread(10, { unread: true });
    list[199] = thread(200, { unread: true });
    render(list);
    scrollTo(1500);
    const landed: Array<string | undefined> = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { landed.push(this.dataset.feedThread); });
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Unread thread above"]')!.click());
    expect(landed).toEqual(["t10"]);
  });

  it("holds the rows being read still when the oldest one drawn folds away as older ones come in", () => {
    const list = threads(1, 200);
    render(list);
    fixture.threads = list.map((one, i) => (i === 159 || i === 160 || i === 161 ? thread(i + 1, { closedAt: NOW }) : one));
    const group = { id: "room", name: "Project room", memberIds: [], threadId: "main", tasks: fixture.threads.map((one) => one.task) } as unknown as Group;
    const readAt = () => document.querySelector('[data-feed-thread="t170"]')!.getBoundingClientRect().top;
    let top = 0;
    act(() => {
      scroller().scrollTop = 500;
      top = readAt();
      root!.render(createElement(RoomFeedView, { group }));
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(document.querySelector('[data-feed-thread="t161"]')).toBeNull();
    expect(names()).toContain("t155");
    expect(readAt()).toBe(top);
  });

  it("starts the pinned threads from their own newest rows", () => {
    render(threads(1, 200).map((one, i) => (i < 60 ? thread(i + 1, { pinned: true }) : one)));
    act(() => document.querySelector<HTMLButtonElement>("[data-feed-pinned-toggle]")!.click());
    expect(names()).toHaveLength(FEED_WINDOW_FIRST);
    expect(names().at(-1)).toBe("t60");
    act(() => document.querySelector<HTMLButtonElement>("[data-feed-pinned-toggle]")!.click());
    expect(names()).toHaveLength(FEED_WINDOW_FIRST);
    expect(names().at(-1)).toBe("t200");
  });
});

describe("feedWindowStart", () => {
  const items = (ids: string[]): FeedItem<FeedRowData>[] => ids.map((threadId) => ({ kind: "row", row: { threadId } as FeedRowData }));
  const ids = Array.from({ length: 100 }, (_, i) => `t${i}`);

  it("stays on the thread it drew first once that thread is folded among closed ones", () => {
    const folded: FeedItem<FeedRowData>[] = [...items(ids.slice(0, 30)), { kind: "fold", key: "t30", threadIds: ["t30", "t31", "t32"] }, ...items(ids.slice(33))];
    expect(feedWindowStart(folded, { start: 31, first: "t31" })).toBe(30);
  });

  it("stays in place when the thread it drew first is deleted", () => {
    expect(feedWindowStart(items(ids.filter((id) => id !== "t40")), { start: 40, first: "t40" })).toBe(40);
  });
});
