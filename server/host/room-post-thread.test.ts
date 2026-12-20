import { describe, expect, it, vi } from "vitest";

import { roomPostThread, titlePostThread } from "./room-post-thread.ts";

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
