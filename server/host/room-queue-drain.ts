import {
  createChannelDrain, drainChannelMessages, QUEUED_CHANNEL_START_FAILURE, queuedChannelInput,
  type ChannelQueueDrainResult, type ChannelQueueItem,
} from "../channel-queue.ts";
import { pressedTarget } from "../replies.ts";
import { settleChatFollowups } from "../message-db.ts";
import { reopenCancelledPress } from "../chat-widgets.ts";
import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import type { Message, Store } from "../store.ts";
import { queuedTurnTrigger, type UsageTrigger } from "../usage-ledger.ts";
import type { MeetingState } from "../room-meetings.ts";
import type { RoomPick } from "../room-pointed.ts";

export interface RoomQueueDrainDeps {
  /** Queued lines are restored and the server takes turns. */
  ready(): boolean;
  store: Pick<Store, "group" | "groupTaskByThread" | "messagesFor" | "appendMessage" | "patchMessage">;
  working(groupId: string, threadId: string): boolean;
  replyTarget(threadId: string, replyToId: string | undefined): Message | undefined;
  start(groupId: string, text: string, replyTo: Message | undefined, sendId: string | undefined, mode: "chat" | "goal", queueId: string, options: {
    threadId: string; sender?: ResolvedSender; trigger?: UsageTrigger; queuedGroup: ChannelQueueItem[]; mentions: string[]; pointed?: RoomPick; meetingId?: string; sessionRole?: string; widgetBotId?: string;
  }): void;
  /** Undefined when the meeting's record is lost. */
  meetingState(meetingId: string): MeetingState | undefined;
  /** The thread's running turn, which the next drain waits behind. */
  running(threadId: string): Promise<void> | undefined;
}

/** Starts each free thread's head group as one turn. A drain told to watch a thread says what became of its group. */
export function createRoomQueueDrain(deps: RoomQueueDrainDeps): (watchThreadId?: string) => ChannelQueueDrainResult | undefined {
  const { store } = deps;

  function drainNow(watchThreadId?: string): ChannelQueueDrainResult | undefined {
    let result: ChannelQueueDrainResult | undefined;
    // The first word on the watched thread is about the line it was watched for.
    function report(threadId: string, outcome: ChannelQueueDrainResult): void {
      if (threadId === watchThreadId) result ??= outcome;
    }
    drainChannelMessages(deps.working, ({ groupId, threadId, items, sessionRole }) => {
      const group = store.group(groupId);
      if (!group || !(group.dm ? group.threadId === threadId : store.groupTaskByThread(group.id, threadId))) {
        report(threadId, "missing");
        return;
      }
      const { head, last, text, mentions, pointed } = queuedChannelInput(items);
      try {
        // Without its meeting the line would run as ordinary room work, above the level meetings keep to.
        if (head.meetingId && !deps.meetingState(head.meetingId)) throw new Error("its meeting could not be found");
        deps.start(groupId, text, pressedTarget(deps.replyTarget(threadId, last.replyToId), last.widgetPress), last.sendId, last.mode, last.id, {
          threadId, ...(sessionRole ? { sessionRole } : {}), sender: head.sender, trigger: queuedTurnTrigger({ trigger: head.trigger, sender: head.sender }),
          queuedGroup: items, widgetBotId: head.widgetBotId, mentions, pointed, ...(head.meetingId ? { meetingId: head.meetingId } : {}),
        });
      } catch (error) {
        for (const item of items) {
          if (item.widgetBotId) reopenCancelledPress(store, threadId, item.id);
          if (!store.messagesFor(threadId).some((message) => message.queueId === item.id && message.role === "user")) {
            store.appendMessage(threadId, { role: "user", kind: "text", text: item.text, replyToId: item.replyToId, sendId: item.sendId, channelMode: item.mode, queueId: item.id, via: item.via, sender: item.sender, ...(item.widgetPress ? { widgetPress: item.widgetPress } : {}) });
          }
        }
        store.appendMessage(threadId, {
          role: "bot",
          kind: "activity",
          tool: { ...failedTurnTool(`${QUEUED_CHANNEL_START_FAILURE} — ${error instanceof Error ? error.message : String(error)}`), failedQueueIds: items.map((item) => item.id) },
        });
        try { settleChatFollowups(items.map((item) => item.id), null); } catch (settleError) { console.warn("channel-queue: could not settle reported start failure", settleError); }
        report(threadId, "failed");
        queueMicrotask(drain);
        return;
      }
      report(threadId, "started");
      queueMicrotask(drain);
      return deps.running(threadId);
    }, {
      over: (meetingId) => {
        const state = deps.meetingState(meetingId);
        return state !== undefined && state !== "open";
      },
      dropped: (threadId) => report(threadId, "ended"),
    });
    return result;
  }

  const drain = createChannelDrain(deps.ready, drainNow);
  return drain;
}
