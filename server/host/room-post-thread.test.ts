import { describe, expect, it, vi } from "vitest";

import { roomPostThread } from "./room-post-thread.ts";

const room = { id: "room-1", threadId: "thread-current" };
const storeWith = (archivedAt?: number) => ({
  activeGroupTask: vi.fn(() => ({ threadId: room.threadId, ...(archivedAt ? { archivedAt } : {}) })),
  createGroupTask: vi.fn(() => ({ threadId: "thread-new" })),
});

describe("roomPostThread", () => {
  it("starts a thread of its own for each post, leaving the room's current thread as it is", () => {
    const store = storeWith();
    expect(roomPostThread(store as never, room, false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, false);
  });

  it("makes the post's thread the current one when the person archived the current thread", () => {
    const store = storeWith(1);
    expect(roomPostThread(store as never, room, false)).toBe("thread-new");
    expect(store.createGroupTask).toHaveBeenCalledWith(room.id, undefined, true);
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
