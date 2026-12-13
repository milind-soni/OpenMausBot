import { describe, expect, it, vi } from "vitest";

import { roomPostThread } from "./room-post-thread.ts";

const room = { id: "room-1", threadId: "thread-current" };
const storeWith = (archivedAt?: number) => ({
  activeGroupTask: vi.fn(() => ({ threadId: room.threadId, ...(archivedAt ? { archivedAt } : {}) })),
  createGroupTask: vi.fn(() => ({ threadId: "thread-new" })),
  titleGroupTaskFromFirstMessage: vi.fn(),
});

describe("roomPostThread", () => {
  it("starts a titled thread of its own for each post, leaving the room's current thread as it is", () => {
    const store = storeWith();
    expect(roomPostThread(store as never, room, "hello", false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, false);
    expect(store.titleGroupTaskFromFirstMessage).toHaveBeenCalledWith(room.id, "hello", "thread-new");
  });

  it("makes the post's thread the current one when the person archived the current thread", () => {
    const store = storeWith(1);
    expect(roomPostThread(store as never, room, "hello", false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, true);
    expect(store.titleGroupTaskFromFirstMessage).toHaveBeenCalledWith(room.id, "hello", "thread-new");
  });

  it("opens no unconfined thread for a confined poster", () => {
    for (const archivedAt of [undefined, 1]) {
      const store = storeWith(archivedAt);
      expect(roomPostThread(store as never, room, "from outside", true)).toBe(room.threadId);
      expect(store.createGroupTask).not.toHaveBeenCalled();
    }
  });
});
