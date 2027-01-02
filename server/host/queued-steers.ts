// A queued message the person steers into the running turn waits on that turn like one they sent straight into it: if the
// turn is stopped before the engine read it (person-first, "Stop and send"), it is queued again and runs next.
import type { ResolvedSender } from "../../shared/wire.ts";
import { hasQueuedPersonMessage, queueSteeredMessage, type HeldSteerQueue } from "../steer-queue.ts";
import type { Message } from "../store.ts";
import type { createPersonFirst } from "./person-first.ts";
import type { RunOwners } from "./run-owner.ts";

export interface QueuedSteersDeps {
  personFirst: Pick<ReturnType<typeof createPersonFirst>, "wait" | "requeueUnread">;
  /** The request a direct thread runs now (index.ts directRequestOwners), and its live turn. */
  request(threadId: string): { stopped?: boolean } | undefined;
  turn(threadId: string): string | undefined;
  busy(botId: string, threadId: string): boolean;
  runOwners: Pick<RunOwners, "arrival" | "askerFirst">;
}

type HeldItem = HeldSteerQueue["items"][number];

/** A line the person typed, not a teammate's ask, an app's, a relay or a bot's unattended work. */
const personsOwn = (item: HeldItem) => !item.unattended && !item.peerAsk && !item.relay && !item.fromApp
  && (item.trigger === undefined || item.trigger.kind === "user" || item.trigger.kind === "owner");

export function createQueuedSteers(deps: QueuedSteersDeps) {
  /** Whether the run that is live now goes on and `sender` may still interrupt it. A receipt can outlive its run:
   * authority to interrupt or requeue cannot follow the thread to a new asker. */
  const runGuard = (botId: string, threadId: string) => {
    const request = deps.request(threadId), turn = deps.turn(threadId);
    return (sender: ResolvedSender | undefined, personPresent: boolean) => () => !!request && !request.stopped && deps.request(threadId) === request
      && (!turn || deps.turn(threadId) === turn) && deps.busy(botId, threadId)
      && deps.runOwners.arrival(threadId, sender, personPresent && Boolean(sender?.id)) !== "queue";
  };
  return {
    runGuard,
    /** Read before the engine is asked; the answer is called with the lines it took and their rows. An unconfirmed line may
     * have been read, so it is never queued again. */
    beforeSteer(botId: string, threadId: string) {
      const guard = runGuard(botId, threadId);
      return (items: readonly HeldItem[], rows: readonly Message[], confirmed: boolean): void => {
        for (const [index, item] of items.entries()) {
          if (!personsOwn(item)) continue;
          deps.personFirst.wait(threadId, {
            current: guard(item.sender, true),
            // The time it was first queued, so it keeps its place among the person's other waiting lines.
            requeue: confirmed ? (note) => void queueSteeredMessage(botId, threadId, item.text, {
              prompt: note ? `${item.prompt}\n\n${note}` : item.prompt, rowId: rows[index]!.id, first: true, queuedAt: item.queuedAt,
              replyToId: item.replyToId, dataContext: item.dataContext, telegramReplyContext: item.telegramReplyContext, sender: item.sender, trigger: item.trigger, via: item.via, callId: item.callId,
              mentions: item.mentions, tagAnswers: item.tagAnswers, aheadOfOthers: deps.runOwners.askerFirst(threadId),
              ...(item.modification ? { modification: true as const, originalRequestId: item.originalRequestId } : {}),
            }) : undefined,
          });
        }
      };
    },
    /** Before the turn is stopped by "Stop and send": what the person steered in and the engine has not read is sent with
     * the queue. A plain Stop never comes here, so it also takes back a steered message still unread. */
    beforeStopAndSend(botId: string, threadId: string): void {
      if (hasQueuedPersonMessage(botId, threadId)) deps.personFirst.requeueUnread(threadId);
    },
  };
}
