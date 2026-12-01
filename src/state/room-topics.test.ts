import { describe, expect, it } from "vitest";
import { initialState, reducer, type AppState, type Group } from "./store";
import { openFeedThread } from "@/lib/room-feed";

const room: Group = { id: "room", threadId: "shared", name: "Plans", memberIds: [], createdAt: 1, defaultResponder: { kind: "mentions" }, messages: [], unread: false, bulletin: "" };
const state = { ...initialState, activeView: "chat", selectedId: "room", groups: [room], config: { features: { roomFeed: true } } } as AppState;
const list = { type: "openRoomTopics", groupId: room.id, focus: "list" } as const;

describe("topic navigation belongs to the viewer, not the shared room", () => {
  it("holds the list through a delayed room-entry load but closes on a named topic, including the same topic", () => {
    const start = reducer(state, list);
    const topic = openFeedThread(room.id, "chosen");
    const loading = reducer(start, { ...topic, roomEntry: true, loadId: "entry" });
    const ready = reducer(loading, { type: "forkPanelLoaded", threadId: "chosen", loadId: "entry", activeLeafId: null, messages: [] });
    expect(ready.roomTopics).toBe(start.roomTopics);
    expect(reducer(ready, { type: "closeRoomTopics", groupId: "other" }).roomTopics).toBe(start.roomTopics);
    expect(reducer(ready, topic)).toMatchObject({ roomTopics: null, groups: [{ threadId: "shared" }] });
  });
  it.each(["list", "composer"] as const)("keeps the %s and its conversation when the same room regains window focus", (focus) => {
    const conversation = reducer(state, openFeedThread(room.id, "chosen"));
    const showing = reducer(conversation, { ...list, focus });
    const refocused = reducer(showing, { type: "select", id: room.id, keepPanel: true });
    expect(refocused.roomTopics).toEqual({ groupId: room.id, focus });
    expect(refocused.forkPanel?.threadId).toBe("chosen");
    expect(refocused.groups[0]?.threadId).toBe("shared");
    expect(reducer(showing, { type: "select", id: "another-room", keepPanel: true })).toMatchObject({ roomTopics: null, forkPanel: null });
  });
  it("keeps a new-topic draft distinct from the list and clears either on navigation away", () => {
    const creating = reducer(state, { type: "select", id: room.id, roomTopics: "composer" });
    expect(creating.roomTopics).toEqual({ groupId: room.id, focus: "composer" });
    const choosing = reducer(creating, list);
    expect(choosing.roomTopics).toEqual({ groupId: room.id, focus: "list" });
    expect(reducer(choosing, list)).toBe(choosing);
    expect(reducer(choosing, { type: "select", id: "some-bot" }).roomTopics).toBeNull();
    expect(reducer(choosing, { type: "showRoutines" }).roomTopics).toBeNull();
    expect(reducer(state, { type: "select", id: room.id }).roomTopics).toBeNull();
  });
});
