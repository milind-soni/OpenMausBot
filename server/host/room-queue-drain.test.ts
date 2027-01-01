import { afterEach, expect, it, vi } from "vitest";

import { holdChannelQueue, queueChannelMessage, queuedChannelSends, restoreChannelMessages, restoreHeldChannelQueue } from "../channel-queue.ts";
import * as journal from "../message-db.ts";
import { finalTurnBlock, roomRoundPasses } from "../room-round-turns.ts";
import type { MeetingState } from "../room-meetings.ts";
import type { Message, Store } from "../store.ts";
import { createRoomQueueDrain, createRoomReplyJournal, pendingRoomReplies } from "./room-queue-drain.ts";

afterEach(() => { vi.restoreAllMocks(); });

function setup(name: string, meetings: Record<string, MeetingState>) {
  const groupId = `room-${name}`, threadId = `thread-${name}`;
  const messages: Partial<Message>[] = [];
  const patchMessage = vi.fn();
  const store = {
    patchMessage,
    group: () => ({ id: groupId }), groupTaskByThread: () => ({ threadId }), messagesFor: () => messages,
    appendMessage: (_threadId: string, message: Partial<Message>) => messages.push(message),
  } as unknown as Store;
  const start = vi.fn();
  const drain = createRoomQueueDrain({
    ready: () => true, store, working: (_groupId, thread) => thread !== threadId, replyTarget: () => undefined, start, running: () => undefined,
    meetingState: (meetingId) => meetings[meetingId],
  });
  return {
    drain, messages, groupId, threadId, start, patchMessage,
    queue: (text: string, meetingId: string) => queueChannelMessage(groupId, threadId, text, { meetingId }).id,
    started: () => start.mock.calls.map(([, text]) => text),
  };
}

it.each([false, true])("resumes only unclaimed responders before later messages after restart (first claimed: %s)", async (claimed) => {
  const { drain, messages, groupId, threadId, start } = setup(`restart-${claimed}`, {});
  const source = { id: "original", role: "user", kind: "text", text: "Both please" } as Message;
  messages.push(source);
  const replies = pendingRoomReplies(groupId, threadId, source, source.text!, [{ id: "one" }, { id: "two" }], {});
  if (claimed) replies.dispatched("one");
  queueChannelMessage(groupId, threadId, "New question");
  replies.save();
  restoreChannelMessages();
  drain(threadId);
  expect(start.mock.calls[0]![6]).toMatchObject({ resumeMessage: source, responderIds: claimed ? ["two"] : ["one", "two"] });
  expect(start.mock.calls[0]![1]).toBe("Both please");
  drain(threadId);
  expect(start.mock.calls[1]![1]).toBe("New question");
  expect(messages).toEqual([source]);
  await Promise.resolve();
  restoreChannelMessages();
  expect(queuedChannelSends(threadId)).toBe(0);
});

it.each([1, 2, 3, 5, 6])("resumes a three-pass round after %i claims without replaying a speaker", async (claims) => {
  const { drain, messages, groupId, threadId, start } = setup(`passes-${claims}`, {});
  const source = { id: "original", role: "user", kind: "text", text: "Discuss" } as Message;
  messages.push(source);
  const round = [{ id: "A" }, { id: "B" }];
  const replies = pendingRoomReplies(groupId, threadId, source, "Discuss", round, {}, 3);
  let count = 0;
  for (const bot of roomRoundPasses(round, 3, (_, pass) => replies.beginPass(pass))) {
    replies.dispatched(bot.id);
    if (++count === claims) break;
  }
  replies.save();
  restoreChannelMessages();
  drain(threadId);
  if (claims === 6) {
    expect(start).not.toHaveBeenCalled();
    return;
  }
  const options = start.mock.calls[0]![6];
  const progress = options.queuedGroup[0].roomResume.round;
  expect(progress).toMatchObject({ turns: 3, pass: Math.ceil(claims / 2) });
  let spoken = new Set<string>();
  const seen: string[] = [];
  for (const id of roomRoundPasses<string>(options.responderIds, progress, (next) => { spoken = next; })) {
    if (!spoken.has(id)) seen.push(id + (finalTurnBlock(spoken) ? "!" : ""));
  }
  expect(seen).toEqual(["A", "B", "A", "B", "A!", "B!"].slice(claims));
  await Promise.resolve();
});

it("retires the saved reply on Stop without cancelling the next queued message", async () => {
  const { drain, messages, groupId, threadId, started } = setup("stop-after-save", {});
  const source = { id: "stop", role: "user", kind: "text", text: "Discuss" } as Message;
  messages.push(source);
  const replies = pendingRoomReplies(groupId, threadId, source, "Discuss", [{ id: "A" }, { id: "B" }], {});
  replies.dispatched("A");
  const saved = createRoomReplyJournal();
  saved.save(replies);
  expect(saved.threads(groupId)).toEqual([threadId]);
  expect(saved.threads("other-room")).toEqual([]);
  saved.cancel("unrelated");
  expect(journal.chatFollowups("channel").some((row) => row.threadId === threadId && row.payload.roomResume)).toBe(true);
  queueChannelMessage(groupId, threadId, "Later");
  saved.cancel(threadId);
  expect(saved.threads(groupId)).toEqual([]);
  restoreChannelMessages();
  expect(queuedChannelSends(threadId)).toBe(1);
  drain(threadId);
  expect(started()).toEqual(["Later"]);
  await Promise.resolve();
});

it("keeps attachment queue IDs and hands off only the pending bot's page selection", async () => {
  const { drain, messages, groupId, threadId, start } = setup("burst", {});
  const source = { id: "last", queueId: "q2", role: "user", kind: "text", text: "second" } as Message;
  messages.push(source);
  const replies = pendingRoomReplies(groupId, threadId, source, "first\n\nsecond", undefined, {});
  replies.routed([{ id: "one" }, { id: "two" }]);
  replies.dispatched("one");
  const pick = { refs: [], blocks: { two: "page selection" } };
  replies.save(["q1", "q2"], pick);
  expect(pick.blocks).toEqual({});
  restoreChannelMessages();
  drain(threadId);
  expect(start.mock.calls[0]![6]).toMatchObject({
    resumeMessage: source, responderIds: ["two"], pointed: { blocks: { two: "page selection" } },
    queuedGroup: [{ roomResume: { queueIds: ["q1", "q2"] } }],
  });
  await Promise.resolve();
});

it("does not restart a finished round or duplicate a deleted message", () => {
  const { drain, messages, groupId, threadId, start } = setup("deleted", {});
  const source = { id: "gone", role: "user", kind: "text", text: "Hello" } as Message;
  const done = pendingRoomReplies(groupId, threadId, source, "Hello", [{ id: "one" }], {});
  done.dispatched("one");
  done.save();
  const pending = pendingRoomReplies(groupId, threadId, source, "Hello", undefined, {});
  pending.routed([{ id: "two" }]);
  pending.save();
  restoreChannelMessages();
  expect(queuedChannelSends(threadId)).toBe(1);
  expect(drain(threadId)).toBe("failed");
  expect(start).not.toHaveBeenCalled();
  expect(messages.some((m) => m.role === "user")).toBe(false);
});

it("reopens only the card whose queued answer failed to start", () => {
  const { drain, messages, groupId, threadId, start, patchMessage } = setup("failed-card", {});
  const { id } = queueChannelMessage(groupId, threadId, "Yes", { widgetBotId: "author" });
  for (const queueId of [id, "other"]) {
    messages.push({ id: queueId, kind: "widget", widget: { settled: { queueId } } } as Message);
  }
  start.mockImplementation(() => { throw new Error("offline"); });
  drain();
  expect(patchMessage).toHaveBeenCalledExactlyOnceWith(threadId, id, { widget: {} });
});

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

it("drops an ended meeting's line that a refused steer gave back only while draining, and says so to that steer", () => {
  const { drain, messages, groupId, threadId, queue, started } = setup("held-line", { over: "ended" });
  const held = holdChannelQueue(groupId, threadId, queue("Theo, one more thing", "over"))!;
  vi.spyOn(journal, "settleChatFollowups").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect(() => restoreHeldChannelQueue(held, { pending: true })).toThrow("disk full");
  expect(drain(threadId)).toBe("ended");
  expect([queuedChannelSends(threadId), started(), messages]).toEqual([0, [], []]);
});

it("lets other threads go on while an ended meeting's line cannot be dropped", () => {
  const stuck = setup("stuck-meeting", {});
  const free = setup("free-room", {});
  stuck.queue("Theo, one more thing", "over");
  queueChannelMessage(free.groupId, free.threadId, "Maya, are you there?");
  const start = vi.fn();
  const write = journal.settleChatFollowups;
  const fail = vi.spyOn(journal, "settleChatFollowups").mockImplementation((ids, status) => {
    if (status === "cancelled") throw new Error("disk full");
    write(ids, status);
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const drain = createRoomQueueDrain({
    ready: () => true, working: () => false, replyTarget: () => undefined, start, running: () => undefined, meetingState: () => "ended",
    store: { group: (id: string) => ({ id }), groupTaskByThread: () => ({}), messagesFor: () => [], appendMessage: vi.fn() } as unknown as Store,
  });
  drain();
  expect(start.mock.calls.map(([, text]) => text)).toEqual(["Maya, are you there?"]);
  expect(queuedChannelSends(stuck.threadId)).toBe(1);
  fail.mockRestore();
  drain();
  expect([start.mock.calls.length, queuedChannelSends(stuck.threadId)]).toEqual([1, 0]);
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
