// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { initialState, type AppState, type Group } from "@/state/store";
import { openThreadBeside } from "./room-feed";
import { openRoomRow, rememberRoomThread, roomEntryThread } from "./last-room-thread";

const state = { ...initialState, config: { features: { roomFeed: true } } as AppState["config"] };
const room = (id: string): Group => ({ id, threadId: `${id}-main`, name: id, memberIds: [], messages: [], bulletin: "", createdAt: 1,
  unread: false, defaultResponder: { kind: "mentions" }, tasks: ["main", "side"].map((suffix) => ({ threadId: `${id}-${suffix}`, title: suffix, createdAt: 1 })) });
const a = room("a"), b = room("b");
const visit = (group: Group, viewer: string | null | undefined = null, place = state) => {
  const dispatch = vi.fn();
  openRoomRow(dispatch, group, place, viewer);
  return dispatch.mock.calls.flat();
};
const select = (id: string) => ({ type: "select", id });
const opened = (ownerId: string, threadId: string) => ({ type: "openForkPanel", kind: "group", ownerId, threadId });
const list = (groupId: string) => ({ type: "openRoomTopics", groupId, focus: "list" });
const enter = (id: string, topic: string) => [select(id), opened(id, topic), list(id)];
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

it("shows Topics over each viewer's own last conversation without switching the shared thread", () => {
  expect(visit(a)).toEqual(enter("a", "a-main"));
  rememberRoomThread(null, "a", "a-side");
  rememberRoomThread(null, "b", "b-main");
  rememberRoomThread("teammate@example.test", "a", "a-main");
  expect(visit(a)).toEqual(enter("a", "a-side"));
  expect(visit(b)).toEqual(enter("b", "b-main"));
  expect(visit(a, "teammate@example.test")).toEqual(enter("a", "a-main"));
  rememberRoomThread(null, "a", null);
  expect(visit(a)).toEqual(enter("a", "a-main"));
  expect(visit(b)).toEqual(enter("b", "b-main"));
});

it("reopens only the drawer when reselecting a room; an open list is already the requested view", () => {
  const panel: AppState["forkPanel"] = { kind: "group", ownerId: "a", threadId: "a-side", messages: [], loading: false, loadId: "load", activeLeafId: null, loadFailed: false };
  const here: AppState = { ...state, selectedId: "a", activeView: "chat", forkPanel: panel };
  expect(visit(a, null, here)).toEqual([list("a")]);
  expect(visit(a, null, { ...here, roomTopics: { groupId: "a", focus: "list" } })).toEqual([]);
  expect(visit(a, null, { ...here, roomTopics: { groupId: "a", focus: "composer" } })).toEqual([list("a")]);
});

it.each(["archived", "deleted", "owned by another room"])("opens the room's current chat when the remembered thread is %s", (why) => {
  rememberRoomThread(null, "a", why === "owned by another room" ? "b-side" : "a-side");
  const tasks = why === "deleted" ? a.tasks!.slice(0, 1) : a.tasks!.map((t) => t.threadId === "a-side" && why === "archived" ? { ...t, archivedAt: 2 } : t);
  expect(visit({ ...a, tasks })).toEqual(enter("a", "a-main"));
});

it("keeps normal selection for old homes, bot-to-bot rooms and phones without forgetting the desktop choice", () => {
  rememberRoomThread(null, "a", "a-side");
  expect(visit(a, null, { ...state, config: null })).toEqual([select("a")]);
  expect(visit({ ...a, dm: true })).toEqual([select("a")]);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  expect(visit(a)).toEqual([select("a")]);
  vi.restoreAllMocks();
  expect(visit(a)).toEqual(enter("a", "a-side"));
});

it("opens only the thread named by an Inbox entry", () => {
  rememberRoomThread(null, "a", "a-side");
  const dispatch = vi.fn();
  expect(openThreadBeside(dispatch, "a-main", { ...state, groups: [a], selectedId: "b" })).toBe(true);
  expect(dispatch.mock.calls.flat()).toEqual([select("a"), opened("a", "a-main")]);
});

it("can open Topics before the viewer is known without borrowing someone else's selection", () => {
  rememberRoomThread(null, "a", "a-side");
  const dispatch = vi.fn();
  openRoomRow(dispatch, a, state, undefined);
  expect(dispatch.mock.calls.flat()).toEqual([select("a"), list("a")]);
  expect(visit(a)).toEqual(enter("a", "a-side"));
});

it("still opens the room if browser storage is unavailable", () => {
  vi.stubGlobal("localStorage", { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } });
  rememberRoomThread(null, "a", "a-side");
  expect(visit(a)).toEqual(enter("a", "a-main"));
});

it("never replies to an archived or just-removed topic as a fallback", () => {
  const tasks = a.tasks!.map((item) => item.threadId === a.threadId ? { ...item, archivedAt: 2 } : item);
  expect(roomEntryThread({ ...a, tasks }, null)).toBe("a-side");
  expect(roomEntryThread({ ...a, tasks }, null, "a-side")).toBeUndefined();
  expect(roomEntryThread({ ...a, tasks: [] }, null)).toBeUndefined();
});
