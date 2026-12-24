import { describe, expect, it, vi } from "vitest";

import { admitRoomThread, askedRoomThreadId, createRoomPostEligibility, roomPostThread, titlePostThread } from "./room-post-thread.ts";

const room = { id: "room-1", threadId: "thread-current" };
const storeWith = (archivedAt?: number) => ({
  activeGroupTask: vi.fn(() => ({ threadId: room.threadId, ...(archivedAt ? { archivedAt } : {}) })),
  createGroupTask: vi.fn(() => ({ threadId: "thread-new" })),
});

describe("roomPostThread", () => {
  it("starts a thread of its own for each post, leaving the room's current thread as it is", () => {
    const store = storeWith();
    expect(roomPostThread(store as never, room, false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, false, undefined, undefined);
  });

  it("makes the post's thread the current one when the person archived the current thread", () => {
    const store = storeWith(1);
    expect(roomPostThread(store as never, room, false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, true, undefined, undefined);
  });

  it("records the posting bot as the thread's opener", () => {
    const store = storeWith();
    expect(roomPostThread(store as never, room, false, "bot-7")).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, false, undefined, "bot-7");
  });

  it("opens no unconfined thread for a confined poster", () => {
    for (const archivedAt of [undefined, 1]) {
      const store = storeWith(archivedAt);
      expect(roomPostThread(store as never, room, true)).toBeUndefined();
      expect(store.createGroupTask).not.toHaveBeenCalled();
    }
  });

  it("leaves the post in the current thread when no thread could be opened", () => {
    const store = { ...storeWith(), createGroupTask: vi.fn(() => null) };
    expect(roomPostThread(store as never, room, false)).toBeUndefined();
  });
});

describe("titlePostThread", () => {
  it("leaves the posted message in place when its thread's title can't be saved", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = { titleGroupTaskFromFirstMessage: vi.fn(() => { throw new Error("disk full"); }) };
      expect(() => titlePostThread(store as never, room.id, "thread-new", "hello")).not.toThrow();
      expect(store.titleGroupTaskFromFirstMessage).toHaveBeenCalledWith(room.id, "hello", "thread-new");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("createRoomPostEligibility", () => {
  it("maps each room-access problem to the post's own refusal", () => {
    const eligible = (problem: "dm" | "not-member" | "private" | "setup") =>
      createRoomPostEligibility({ roomTalks: () => ({ ok: false as const, problem }) })({} as never, room as never, "thread-1");
    expect(eligible("dm")).toMatchObject({ status: 400 });
    expect(eligible("not-member")).toMatchObject({ status: 403, error: "you are not a member of that room" });
    expect(eligible("private")).toMatchObject({ status: 403 });
    expect(eligible("setup")).toMatchObject({ status: 409 });
    expect(createRoomPostEligibility({ roomTalks: () => ({ ok: true as const }) })({} as never, room as never, "thread-1")).toEqual({ ok: true });
  });
});

describe("askedRoomThreadId", () => {
  it("names no thread for an absent field and refuses a field that is not a thread id", () => {
    expect(askedRoomThreadId({})).toBe("");
    expect(askedRoomThreadId({ roomThreadId: "  t-1  " })).toBe("t-1");
    expect(askedRoomThreadId({ roomThreadId: 7 })).toBeNull();
    expect(askedRoomThreadId({ roomThreadId: null })).toBeNull();
    expect(askedRoomThreadId({ roomThreadId: "   " })).toBeNull();
  });
});

describe("admitRoomThread", () => {
  const admission = (over: Record<string, unknown> = {}) => admitRoomThread({
    askedThreadId: "t-1",
    store: { groupTaskByThread: () => ({ threadId: "t-1" }) } as never,
    room,
    fromThreadId: "t-own",
    sees: () => true,
    guestDriven: () => false,
    mayReach: () => true,
    outsideStaysHere: "outside stays here",
    ...over,
  });

  it("admits a post that names no thread", () => {
    expect(admission({ askedThreadId: "" })).toEqual({ ok: true });
  });

  it("refuses a thread that is not of that room, or one the turn cannot see", () => {
    expect(admission({ store: { groupTaskByThread: () => undefined } })).toMatchObject({ status: 404 });
    expect(admission({ sees: () => false })).toMatchObject({ status: 404 });
  });

  it("refuses a guest-driven turn and one outside the lineage", () => {
    expect(admission({ guestDriven: () => true })).toMatchObject({ status: 403, error: "outside stays here" });
    expect(admission({ mayReach: () => false })).toMatchObject({ status: 403, error: "outside stays here" });
  });

  it("refuses an archived thread", () => {
    expect(admission({ store: { groupTaskByThread: () => ({ threadId: "t-1", archivedAt: 5 }) } })).toMatchObject({ status: 409 });
    expect(admission()).toEqual({ ok: true });
  });
});
