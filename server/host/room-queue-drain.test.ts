import { expect, it, vi } from "vitest";

import { queueChannelMessage, queuedChannelSends } from "../channel-queue.ts";
import { chatFollowups } from "../message-db.ts";
import type { Store } from "../store.ts";
import { createRoomQueueDrain } from "./room-queue-drain.ts";

it("drops a line still waiting from a meeting that has ended, and goes on with the ones after it", async () => {
  const groupId = "room-ended-meeting", threadId = "thread-ended-meeting";
  const store = { group: () => ({ id: groupId }), groupTaskByThread: () => ({ threadId }), messagesFor: () => [], appendMessage: vi.fn() } as unknown as Store;
  const start = vi.fn();
  const drain = createRoomQueueDrain({
    ready: () => true, store, working: (_groupId, thread) => thread !== threadId, replyTarget: () => undefined, start, running: () => undefined,
    meetingOver: (meetingId) => meetingId === "meeting-ended",
  });
  const over = queueChannelMessage(groupId, threadId, "Theo, one more thing", { meetingId: "meeting-ended" });
  queueChannelMessage(groupId, threadId, "Maya, are you there?", { meetingId: "meeting-open" });
  drain();
  await vi.waitFor(() => expect(queuedChannelSends(threadId)).toBe(0));
  expect(start.mock.calls.map(([, text]) => text)).toEqual(["Maya, are you there?"]);
  await vi.waitFor(() => expect(chatFollowups("channel").find((row) => row.id === over.id)).toBeUndefined());
  expect(store.appendMessage).not.toHaveBeenCalled();
});
