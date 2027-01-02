import {
  createChannelDrain, drainChannelMessages, QUEUED_CHANNEL_START_FAILURE, queuedChannelInput,
  type ChannelQueueDrainResult, type ChannelQueueItem,
} from "../channel-queue.ts";
import { pressedTarget } from "../replies.ts";
import { saveChatFollowup, settleChatFollowups } from "../message-db.ts";
import { newId } from "../contracts.ts";
import { reopenCancelledPress } from "../chat-widgets.ts";
import { failedTurnRow as failedTurnTool } from "../limit-lines.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import type { Message, Store } from "../store.ts";
import { queuedTurnTrigger, type UsageTrigger } from "../usage-ledger.ts";
import type { MeetingState } from "../room-meetings.ts";
import type { RoomPick } from "../room-pointed.ts";
import type { RoomRoundProgress } from "../room-round-turns.ts";

export function pendingRoomReplies(groupId: string, threadId: string, message: Message, text: string,
  responders: readonly { id: string }[] | undefined, options: { trigger?: UsageTrigger; mentions?: string[]; widgetBotId?: string },
  plan: number | RoomRoundProgress = 1) {
  const turns = typeof plan === "number" ? plan : plan.turns;
  let pass = typeof plan === "number" ? 1 : plan.pass;
  const dispatched = new Set<string>(typeof plan === "number" ? [] : plan.dispatched);
  let roster = responders?.map((bot) => bot.id);
  return {
    routed(bots: readonly { id: string }[]) { roster = bots.map((bot) => bot.id); },
    beginPass(next: number) {
      if (next !== pass) dispatched.clear();
      pass = next;
    },
    dispatched(botId: string) { dispatched.add(botId); },
    save(queueIds?: string[], pick?: RoomPick) {
      const pending = roster?.filter((id) => !dispatched.has(id));
      if (roster?.length === 0 || (pass === turns && pending?.length === 0)) return;
      const blocks = Object.entries(pick?.blocks ?? {}).filter(([id]) => !pending || pending.includes(id));
      const payload: ChannelQueueItem = {
        id: newId(), text, queuedAt: Date.now(), mode: "chat", sender: message.sender,
        replyToId: message.replyToId, trigger: options.trigger, mentions: options.mentions,
        widgetBotId: options.widgetBotId, widgetPress: message.widgetPress,
        ...(pick && blocks.length ? { pointed: { refs: pick.refs, blocks: Object.fromEntries(blocks) } } : {}),
        ...(message.via === "api" ? { via: "api" } : {}),
        roomResume: {
          messageId: message.id, queueIds, responderIds: turns > 1 ? roster : pending,
          ...(turns > 1 ? { round: { turns, pass, dispatched: [...dispatched] } } : {}),
        },
      };
      saveChatFollowup({ id: payload.id, kind: "channel", ownerId: groupId, threadId, payload });
      if (pick) for (const [id] of blocks) delete pick.blocks[id];
      return { groupId, threadId, id: payload.id };
    },
  };
}

export function createRoomReplyJournal() {
  const saved = new Map<string, { groupId: string; ids: string[] }>();
  return {
    save(replies: ReturnType<typeof pendingRoomReplies>, queueIds?: string[], pick?: RoomPick) {
      const row = replies.save(queueIds, pick);
      if (!row) return;
      const entry = saved.get(row.threadId);
      saved.set(row.threadId, { groupId: row.groupId, ids: [...entry?.ids ?? [], row.id] });
    },
    threads(groupId: string): string[] {
      return [...saved.entries()].filter(([, entry]) => entry.groupId === groupId).map(([threadId]) => threadId);
    },
    cancel(threadId: string) {
      const entry = saved.get(threadId);
      if (!entry) return;
      try {
        settleChatFollowups(entry.ids, null);
        saved.delete(threadId);
      } catch (error) {
        console.warn("Could not retire saved room replies", error);
      }
    },
  };
}

export interface RoomQueueDrainDeps {
  /** Queued lines are restored and the server takes turns. */
  ready(): boolean;
  store: Pick<Store, "group" | "groupTaskByThread" | "messagesFor" | "appendMessage" | "patchMessage">;
  working(groupId: string, threadId: string): boolean;
  replyTarget(threadId: string, replyToId: string | undefined): Message | undefined;
  start(groupId: string, text: string, replyTo: Message | undefined, sendId: string | undefined, mode: "chat" | "goal", queueId: string, options: {
    threadId: string; sender?: ResolvedSender; trigger?: UsageTrigger; queuedGroup: ChannelQueueItem[]; mentions: string[]; pointed?: RoomPick; meetingId?: string; widgetBotId?: string;
    resumeMessage?: Message; responderIds?: string[];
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
    drainChannelMessages(deps.working, ({ groupId, threadId, items }) => {
      const group = store.group(groupId);
      if (!group || !(group.dm ? group.threadId === threadId : store.groupTaskByThread(group.id, threadId))) {
        report(threadId, "missing");
        return;
      }
      const { head, last, text, mentions, pointed } = queuedChannelInput(items);
      try {
        const resume = head.roomResume;
        const source = resume && store.messagesFor(threadId).find((m) => m.id === resume.messageId && m.role === "user");
        if (resume && !source) throw new Error("the original room message is no longer available");
        // Without its meeting the line would run as ordinary room work, above the level meetings keep to.
        if (head.meetingId && !deps.meetingState(head.meetingId)) throw new Error("its meeting could not be found");
        deps.start(groupId, text, pressedTarget(deps.replyTarget(threadId, last.replyToId), last.widgetPress), last.sendId, last.mode, last.id, {
          threadId, sender: head.sender, trigger: queuedTurnTrigger({ trigger: head.trigger, sender: head.sender }),
          queuedGroup: items, widgetBotId: head.widgetBotId, mentions, pointed, ...(head.meetingId ? { meetingId: head.meetingId } : {}),
          ...(source ? { resumeMessage: source, responderIds: resume?.responderIds } : {}),
        });
      } catch (error) {
        for (const item of items) {
          if (item.widgetBotId) reopenCancelledPress(store, threadId, item.id);
          if (!item.roomResume && !store.messagesFor(threadId).some((message) => message.queueId === item.id && message.role === "user")) {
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
