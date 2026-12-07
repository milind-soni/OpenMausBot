import { describe, expect, it, vi } from "vitest";

import { roomPostThread } from "./room-post-thread.ts";

const room = { id: "room-1", threadId: "thread-archived" };
const storeWith = (archivedAt?: number) => ({
  activeGroupTask: vi.fn(() => ({ threadId: room.threadId, ...(archivedAt ? { archivedAt } : {}) })),
  createGroupTask: vi.fn(() => ({ threadId: "thread-new" })),
  titleGroupTaskFromFirstMessage: vi.fn(),
});

describe("roomPostThread", () => {
  it("opens a titled fresh thread when the room's current thread is archived", () => {
    const store = storeWith(1);
    expect(roomPostThread(store as never, room, "hello", false)).toBe("thread-new");
    expect(store.titleGroupTaskFromFirstMessage).toHaveBeenCalledWith(room.id, "hello", "thread-new");
  });

  it("keeps the current thread when it is not archived", () => {
    const store = storeWith();
    expect(roomPostThread(store as never, room, "hello", false)).toBe(room.threadId);
    expect(store.createGroupTask).not.toHaveBeenCalled();
  });

  it("opens no unconfined thread for a confined poster, even when the current thread is archived", () => {
    const store = storeWith(1);
    expect(roomPostThread(store as never, room, "from outside", true)).toBe(room.threadId);
    expect(store.createGroupTask).not.toHaveBeenCalled();
  });
});
