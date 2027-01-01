// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => store, currentTaskBot: (bot: object) => bot }));
vi.mock("@/lib/default-bot", () => ({ useViewerEmail: () => null }));
vi.mock("@/lib/room-feed", async (original) => ({ ...await original<object>(),
  roomFeedShows: (_config: unknown, group?: { dm?: boolean }) => Boolean(group) && !group!.dm }));
vi.mock("./room-feed/use-room-feed", async (original) => ({ ...await original<object>(), useRoomFeedHere: () => true }));
vi.mock("./room-feed/use-room-work", () => ({ useRoomWorkStatuses: () => new Map() }));
vi.mock("./room-feed/ThreadPanelHeading", () => ({ ThreadPanelHeading: () => null }));
// The drawer's own list, keys and clicks are RoomTopicsDrawer.dom.test.ts's; here, how the thread opens and answers it.
vi.mock("./room-feed/RoomTopicsDrawer", () => ({
  RoomTopicsDrawer: ({ selected, onPick, onClose }: { selected: string; onPick: (id: string) => void; onClose: (refocus: boolean) => void }) =>
    createElement("aside", { id: "room-topics-drawer", "data-selected": selected },
      createElement("button", { "data-pick": "a", onClick: () => onPick("a") }),
      createElement("button", { "data-pick": "b", onClick: () => onPick("b") }),
      createElement("button", { "data-escape": "", onClick: () => onClose(true) })),
}));
vi.mock("./ChatView", () => ({ ChatView: () => null }));
vi.mock("./GroupView", () => ({ GroupView: () => createElement("div", { "data-tour": "composer" }, createElement("textarea")) }));

import { ForkPanel } from "./ForkPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const room = { id: "room", name: "Launch room", threadId: "a", memberIds: [], messages: [],
  tasks: [{ threadId: "a", title: "Plan the launch", createdAt: 1 }, { threadId: "b", title: "Logo files", createdAt: 2 }] };
const panel = (threadId: string) => ({ kind: "group", ownerId: "room", threadId, messages: [], loadId: `load-${threadId}`, loading: false });
const render = () => act(() => root.render(createElement(ForkPanel)));
const topics = () => container.querySelector<HTMLButtonElement>("[data-thread-topics]");
const drawer = () => container.querySelector<HTMLElement>("#room-topics-drawer");
const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());

beforeEach(() => {
  store.dispatch.mockClear();
  store.state = { config: {}, activeView: "chat", selectedId: "room", forkPanel: panel("a"), bots: [], groups: [room] };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

it("opens Topics from a room thread's header and switches the thread from it without leaving the feed", () => {
  render();
  expect(topics()?.getAttribute("aria-label")).toBe("Topics");
  expect(topics()?.getAttribute("aria-expanded")).toBe("false");
  expect(drawer()).toBeNull();
  click("[data-thread-topics]");
  expect(drawer()?.getAttribute("data-selected")).toBe("a");
  expect(topics()?.getAttribute("aria-expanded")).toBe("true");
  expect(topics()?.getAttribute("aria-controls")).toBe("room-topics-drawer");
  click("[data-pick='b']");
  // The same way a feed row opens it: beside the feed, the cursor in its composer, where its own draft waits.
  expect(store.dispatch).toHaveBeenCalledWith({ type: "openForkPanel", kind: "group", ownerId: "room", threadId: "b", focusComposer: true });
  expect(store.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "switchGroupTask" }));
  expect(drawer()).toBeNull();
  store.state = { ...store.state, forkPanel: panel("b") };
  render();
  expect(container.querySelector("[data-thread-panel]")?.getAttribute("data-thread-panel")).toBe("b");
  expect(drawer()).toBeNull();
});

it("picking the open thread only closes the drawer and puts the cursor in its composer", () => {
  render();
  click("[data-thread-topics]");
  click("[data-pick='a']");
  expect(store.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel" }));
  expect(drawer()).toBeNull();
  expect(document.activeElement).toBe(container.querySelector("[data-tour='composer'] textarea"));
});

it("closes on Escape with the focus back on Topics, and pressing Topics again closes it", () => {
  render();
  click("[data-thread-topics]");
  click("[data-escape]");
  expect(drawer()).toBeNull();
  expect(document.activeElement).toBe(topics());
  click("[data-thread-topics]");
  expect(drawer()).not.toBeNull();
  click("[data-thread-topics]");
  expect(drawer()).toBeNull();
});

it("closes when another thread opens over it, from the feed or the Inbox", () => {
  render();
  click("[data-thread-topics]");
  store.state = { ...store.state, forkPanel: panel("b") };
  render();
  expect(drawer()).toBeNull();
  // Back on the first thread, the drawer stays closed until asked for again.
  store.state = { ...store.state, forkPanel: panel("a") };
  render();
  expect(drawer()).toBeNull();
  expect(topics()?.getAttribute("aria-expanded")).toBe("false");
});

it("offers no Topics for a bot's fork or a direct message", () => {
  store.state = { ...store.state, forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork", messages: [], loadId: "load", loading: false },
    bots: [{ id: "bot", name: "Bot", tasks: [{ threadId: "fork", title: "Fork" }] }] };
  render();
  expect(topics()).toBeNull();
  store.state = { ...store.state, forkPanel: panel("a"), bots: [], groups: [{ ...room, dm: true }] };
  render();
  expect(topics()).toBeNull();
});

it("names a bot's conversation opened beside the chat by its own title", () => {
  store.state = { ...store.state, selectedId: "other", forkPanel: { ...panel("t2"), kind: "bot", ownerId: "scout" },
    bots: [{ id: "scout", name: "Scout", threadId: "t1", tasks: [{ threadId: "t2", title: "Fix the login", createdAt: 1 }] }] };
  render();
  expect(container.querySelector("h2")?.textContent).toBe("Fix the login");
});
