import { describe, expect, it } from "vitest";
import type { RoomThreadSummary } from "../../../shared/room-threads";
import type { GroupTask } from "@/state/store";
import { feedThreads } from "./use-room-threads";

const task = (threadId: string, extra: Partial<GroupTask> = {}): GroupTask => ({ threadId, title: threadId, createdAt: 1, ...extra });
const summary = (threadId: string, at: number): RoomThreadSummary =>
  ({ threadId, first: { text: threadId, speaker: { person: {} }, at }, replies: 0, lastReplyAt: null, repliers: [] });

describe("the feed's threads", () => {
  it("leaves archived threads out unless asked for them, oldest first either way", () => {
    const tasks = [task("old"), task("put-away", { archivedAt: 0 }), task("new")];
    const summaries = [summary("new", 30), summary("put-away", 20), summary("old", 10)];
    expect(feedThreads(tasks, summaries).map((thread) => thread.task.threadId)).toEqual(["old", "new"]);
    expect(feedThreads(tasks, summaries, true).map((thread) => thread.task.threadId)).toEqual(["old", "put-away", "new"]);
  });

  it("keeps a pinned title-only thread in the room feed after it is read", () => {
    const summaries = [{ ...summary("plan", 2), first: null }];
    const plan = task("plan", { pinned: true, unread: false });
    expect(feedThreads([plan], summaries)).toMatchObject([{ task: plan, unsaid: true }]);
    expect(feedThreads([{ ...plan, pinned: undefined }], summaries)).toEqual([]);
    expect(feedThreads([{ ...plan, archivedAt: 0 }], summaries)).toEqual([]);
    expect(feedThreads([plan], summaries, false, true)).toEqual([]);
  });

  it("keeps an unread room thread reachable when it has no first line", () => {
    const empty = { ...summary("hidden", 2), first: null };
    const hidden = task("hidden", { unread: true });
    const tasks = [task("visible"), hidden, task("empty")];
    const summaries = [summary("visible", 10), empty, { ...empty, threadId: "empty" }];
    expect(feedThreads(tasks, summaries).map(({ task }) => task.threadId)).toEqual(["hidden", "visible"]);
    expect(feedThreads([{ ...hidden, unread: false }], summaries)).toEqual([]);
    expect(feedThreads([{ ...hidden, archivedAt: 0 }], summaries)).toEqual([]);
  });
});
