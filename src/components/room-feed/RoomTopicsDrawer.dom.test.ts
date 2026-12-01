// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkStatus } from "@/lib/room-work";
import type { Group, GroupTask } from "@/state/store";
import type { FeedThread } from "./use-room-threads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ threads: [] as FeedThread[], state: { config: {
  team: false, profile: { name: "Sam", avatarUrl: "/api/attachments/5f0c2b1e-8a43-4c1d-9e7a-2b6f1d3c4e5a.webp" },
} } }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => vi.fn(), useStoreSelector: (select: (s: typeof fixture.state) => unknown) => select(fixture.state) }));
vi.mock("./use-room-threads", () => ({ useRoomThreads: () => ({ threads: fixture.threads, failed: false, retry: vi.fn() }) }));
const { RoomTopicsDrawer } = await import("./RoomTopicsDrawer");

const at = Date.UTC(2026, 10, 27);
const thread = (threadId: string, extra: Partial<GroupTask> = {}): FeedThread => ({
  task: { threadId, title: threadId, createdAt: at, ...extra },
  summary: { threadId, first: { speaker: { person: { name: "Ana" } }, text: `Start ${threadId}`, at }, replies: 0, lastReplyAt: null, repliers: [] },
});
let root: Root | null = null;
const render = (threads: FeedThread[], work = new Map<string, WorkStatus>()) => {
  fixture.threads = threads;
  const group: Group = { id: "room", name: "Project room", memberIds: [], threadId: "main", tasks: threads.map(one => one.task),
    defaultResponder: { kind: "mentions" }, createdAt: at, messages: [], unread: false, bulletin: "" };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(RoomTopicsDrawer, { group, work, bots: [], request: { groupId: group.id, focus: "list" }, closing: false,
    onNew: vi.fn(), onPick: vi.fn(), onRemove: vi.fn(), onClose: vi.fn(), onDismiss: vi.fn(), onSettings: vi.fn() })));
};
afterEach(() => { act(() => root?.unmount()); root = null; document.body.replaceChildren(); fixture.state.config.team = false; });

it("starts a short list just under the drawer header and shows each topic's work status on its own row", () => {
  render([thread("new"), thread("older")], new Map([["new", { kind: "needs", label: "Needs Mira", someoneElse: true }]]));
  const rows = document.querySelectorAll("#room-topics-drawer ol > li");
  expect([...rows].map(row => row.getAttribute("data-feed-thread"))).toEqual(["new", "older"]);
  expect(rows[0]!.querySelector('[data-feed-work="needs"]')?.textContent).toBe("Needs Mira");
  expect(rows[1]!.querySelector("[data-feed-work]")).toBeNull();
  expect(document.activeElement?.id).toBe("room-topics-drawer");
});

it("shows the viewer's profile photo on their topic and reply, but not on someone else's topic", () => {
  const mine = thread("mine"), other = thread("other");
  mine.summary.first.speaker = { person: {} };
  other.summary.replies = 1; other.summary.repliers = [{ person: {} }];
  render([mine, other]);
  const face = "[data-avatar-kind=person]";
  expect(document.querySelector(`[data-feed-thread=mine] ${face}`)?.getAttribute("src")).toBe(fixture.state.config.profile.avatarUrl);
  expect(document.querySelector(`[data-feed-thread=other] ${face}`)?.getAttribute("data-avatar")).toBe("initials");
  expect(document.querySelector(`[data-feed-thread=other] [data-feed-repliers] ${face}`)?.getAttribute("src")).toBe(fixture.state.config.profile.avatarUrl);
});

it("keeps a topic closed by a bot folded until requested", () => {
  render([thread("t1", { closedAt: at, closedBy: { id: "maus", name: "MausBot" } } as Partial<GroupTask>)]);
  const fold = document.querySelector<HTMLButtonElement>("[data-feed-fold]")!;
  expect(fold.textContent).toBe("1 closed thread");
  act(() => fold.click());
  expect(document.querySelector('[data-feed-thread="t1"]')).not.toBeNull();
});

it.each([false, true])("offers the splitting hint in an empty room only on a Team Cloud (team: %s)", team => {
  fixture.state.config.team = team;
  render([]);
  expect(document.querySelector("#room-topics-drawer")?.textContent).toContain("No threads yet");
  expect(Boolean(document.querySelector("[data-feed-split-hint]"))).toBe(team);
});
