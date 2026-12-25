import { sameDrawnBot } from "@/lib/drawn-bots";
import { roomThreadAttention, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { threadRowCloser } from "@/lib/room-thread-close";
import type { WorkStatus } from "@/lib/room-work";
import type { Bot, Group } from "@/state/store";
import { isArchived } from "../SidebarThreadRow";
import type { FeedRowData } from "./RoomFeedRow";
import type { FeedThread } from "./use-room-threads";

export function sameFeedBots(previous: readonly Bot[], next: readonly Bot[]): boolean {
  return previous.length === next.length && previous.every((bot, i) => {
    const current = next[i]!;
    return bot === current || (bot.activity === current.activity && bot.yourAccess === current.yourAccess && sameDrawnBot(bot, current));
  });
}

/** One of a room's threads as a feed row: the room's feed and the Topics drawer inside a thread draw the same row.
 * `latest`: how many of its last replies to show under its first line (all the summary carries when left out). */
export function feedRow(group: Group, { task, summary, unsaid }: FeedThread, bots: readonly Bot[], work: WorkStatus | undefined, latest?: number): FeedRowData {
  const { waiting, unread } = roomThreadAttention(group, task, bots);
  return {
    threadId: task.threadId,
    speaker: summary.first.speaker,
    text: summary.first.text,
    clipped: summary.first.clipped,
    unsaid,
    at: summary.first.at,
    replies: summary.replies,
    lastReplyAt: summary.lastReplyAt,
    repliers: summary.repliers,
    latest: latest === undefined ? summary.latest : summary.latest?.slice(-latest),
    // A piece of work waiting on someone else does not wait on the viewer.
    mark: waiting && !work?.someoneElse ? "waiting" : unread ? "unread" : null,
    held: task.manualUnread === true,
    excuse: summary.excuse,
    working: roomThreadWorking(group, task.threadId),
    workingBotId: roomThreadSpeakerId(group, task.threadId),
    title: task.title,
    named: task.titleMode === "manual",
    pinned: task.pinned === true,
    archived: isArchived(task),
    closedBy: threadRowCloser(task),
    owner: task.owner,
    work,
  };
}

/** A closed thread folds away once nothing in it waits to be seen: not unread, not waiting, not running, not pinned and
 * not the one open beside the feed. */
export const foldsAway = (row: FeedRowData, openThread: string | null | undefined) =>
  Boolean(row.closedBy) && row.mark === null && !row.working && !row.pinned && row.threadId !== openThread;
