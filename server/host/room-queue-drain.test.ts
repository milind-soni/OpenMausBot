import { expect, it, vi } from "vitest";

import { queueChannelMessage, queuedChannelSends } from "../channel-queue.ts";
import * as journal from "../message-db.ts";
import type { MeetingState } from "../room-meetings.ts";
import type { Message, Store } from "../store.ts";
import { createRoomQueueDrain } from "./room-queue-drain.ts";

function setup(name: string, meetings: Record<string, MeetingState>) {
  const groupId = `room-${name}`, threadId = `thread-${name}`;
  const messages: Partial<Message>[] = [];
  const store = {
    group: () => ({ id: groupId }), groupTaskByThread: () => ({ threadId }), messagesFor: () => messages,
    appendMessage: (_threadId: string, message: Partial<Message>) => messages.push(message),
  } as unknown as Store;
  const start = vi.fn();
  const drain = createRoomQueueDrain({
    ready: () => true, store, working: (_groupId, thread) => thread !== threadId, replyTarget: () => undefined, start, running: () => undefined,
    meetingState: (meetingId) => meetings[meetingId],
  });
  return {
    drain, messages, threadId,
    queue: (text: string, meetingId: string) => queueChannelMessage(groupId, threadId, text, { meetingId }).id,
    started: () => start.mock.calls.map(([, text]) => text),
  };
}

it("drops a line still waiting from a meeting that has ended, and goes on with the ones after it", async () => {
  const { drain, messages, threadId, queue, started } = setup("ended-meeting", { over: "ended", now: "open" });
  const settled = vi.spyOn(journal, "settleChatFollowups");
  const over = queue("Theo, one more thing", "over");
  const open = queue("Maya, are you there?", "now");
  drain();
  await vi.waitFor(() => expect(queuedChannelSends(threadId)).toBe(0));
  expect(started()).toEqual(["Maya, are you there?"]);
  expect(messages).toEqual([]);
  // A row marked as dispatched comes back as words in the thread after a restart.
  expect(settled.mock.calls.filter(([ids]) => ids.includes(over))).toEqual([[[over], "cancelled"]]);
  expect(settled).toHaveBeenCalledWith([open], "dispatching");
});

it("keeps the words of a line whose meeting is lost, and says it did not start", () => {
  const { drain, messages, queue, started } = setup("lost-meeting", {});
  queue("Theo, one more thing", "lost");
  drain();
  expect(started()).toEqual([]);
  expect(messages).toMatchObject([
    { role: "user", text: "Theo, one more thing" },
    { role: "bot", kind: "activity", tool: { ok: false } },
  ]);
});
