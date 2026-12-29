import { describe, expect, it } from "vitest";

import { openPlace } from "@/hooks/use-view-history";
import { newChatThreadId } from "@/state/new-chat";
import type { Action, AppState } from "@/state/store";
import { currentPlace, EMPTY_VIEW_HISTORY, placeOpens, recordPlace, stepIndex, VIEW_HISTORY_LIMIT, type ViewPlace } from "./view-history";

const chat = (id: string, threadId?: string): ViewPlace => ({ view: "chat", id, threadId });
const routines: ViewPlace = { view: "routines" };
const record = (...places: ViewPlace[]) => places.reduce(recordPlace, EMPTY_VIEW_HISTORY);
const owners = { bots: [{ id: "a" }, { id: "b" }], groups: [{ id: "room" }] } as unknown as Pick<AppState, "bots" | "groups">;

describe("view history", () => {
  it("adds each new place and points at it", () => {
    const history = record(chat("a", "t1"), chat("a", "t2"), routines);
    expect(history.entries).toEqual([chat("a", "t1"), chat("a", "t2"), routines]);
    expect(history.index).toBe(2);
  });

  it("keeps the same history when the place on screen does not change", () => {
    const history = record(chat("a", "t1"));
    expect(recordPlace(history, chat("a", "t1"))).toBe(history);
  });

  it("drops the places gone back from when a new place opens", () => {
    const back = { ...record(chat("a"), chat("b"), routines), index: 0 };
    const history = recordPlace(back, { view: "files" });
    expect(history.entries).toEqual([chat("a"), { view: "files" }]);
    expect(history.index).toBe(1);
  });

  it(`keeps the last ${VIEW_HISTORY_LIMIT} places`, () => {
    const history = record(...Array.from({ length: VIEW_HISTORY_LIMIT + 5 }, (_, i) => chat("a", `t${i}`)));
    expect(history.entries).toHaveLength(VIEW_HISTORY_LIMIT);
    expect(history.entries[0]).toEqual(chat("a", "t5"));
    expect(history.index).toBe(VIEW_HISTORY_LIMIT - 1);
  });

  it("steps back and forward past places that are gone, and stops at the ends", () => {
    const history = { ...record(chat("a"), chat("gone"), routines), index: 2 };
    const opens = (place: ViewPlace) => placeOpens(owners, place);
    expect(stepIndex(history, -1, opens)).toBe(0);
    expect(stepIndex({ ...history, index: 0 }, 1, opens)).toBe(2);
    expect(stepIndex({ ...history, index: 0 }, -1, opens)).toBeNull();
    expect(stepIndex(history, 1, opens)).toBeNull();
    expect(opens({ view: "web-panel", id: null })).toBe(false);
  });

  it("names the place on screen: a bot's thread (the one it is opening), a room's, a page, a web panel", () => {
    const state = {
      activeView: "chat", selectedId: "a", webPanelId: undefined,
      bots: [{ id: "a", threadId: "t1", switchingTo: "t2" }], groups: [{ id: "room", threadId: "r1" }],
    } as unknown as AppState;
    expect(currentPlace(state)).toEqual(chat("a", "t2"));
    expect(currentPlace({ ...state, selectedId: "room" })).toEqual(chat("room", "r1"));
    expect(currentPlace({ ...state, activeView: "routines" })).toEqual(routines);
    expect(currentPlace({ ...state, activeView: "web-panel", webPanelId: "p" })).toEqual({ view: "web-panel", id: "p" });
    expect(currentPlace({ ...state, selectedId: "" })).toBeNull();
  });
});

describe("view history with a room's feed", () => {
  const feedState = {
    activeView: "chat", selectedId: "room", webPanelId: undefined, newChat: null, forkPanel: null, config: { features: { roomFeed: true } },
    bots: [{ id: "a", threadId: "t1" }], groups: [{ id: "room", threadId: "r1" }],
  } as unknown as AppState;

  it("names the thread open over the feed, not the room's current one", () => {
    expect(currentPlace(feedState)).toEqual(chat("room"));
    const panel = { kind: "group", ownerId: "room", threadId: "r2" } as AppState["forkPanel"];
    expect(currentPlace({ ...feedState, forkPanel: panel })).toEqual(chat("room", "r2"));
  });

  it("opens that thread over the feed again, even when it is the room's current one", () => {
    const sent: Action[] = [];
    openPlace(feedState, (action) => sent.push(action), chat("room", "r1"));
    expect(sent).toEqual([{ type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "r1" }]);
  });

  it("names a bot's blank new chat, with its project", () => {
    const state = { ...feedState, selectedId: "a", newChat: { session: 1, botId: "a", projectId: "p", held: [] } } as unknown as AppState;
    expect(currentPlace(state)).toEqual({ view: "chat", id: "a", threadId: newChatThreadId("a"), projectId: "p" });
  });
});
