// The thread a wait_until thread_idle wait watches: which threads a bot may name, and whether work still runs or waits there.
import { hasQueuedSteeredMessages } from "../steer-queue.ts";
import { queuedChannelSends } from "../channel-queue.ts";
import { chiefTidies } from "../chief-of-staff.ts";
import { archivedOnResult } from "./finished-work.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import { reachablePeers } from "../peer-roster.ts";
import { recallRooms } from "../recall.ts";
import type { BotRecord, GroupRecord, Store, TaskRecord } from "../store.ts";

const ENDED: ReadonlySet<HandoffView["status"]> = new Set(["completed", "failed", "cancelled"]);

type Found =
  | { room: false; ownerId: string; task: TaskRecord }
  | { room: true; group: GroupRecord; title: string; archived: boolean };

export interface WatchedThreadsDeps {
  store: Pick<Store, "bot" | "bots" | "groups" | "taskByThread" | "groupTaskByThread">;
  coordinator: Pick<Coordinator, "active" | "activeDirect" | "awaitingTeammateThreads">;
  roomFeedsBot(room: GroupRecord, bot: BotRecord): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  /** A speaker or queued room work holds this room thread. */
  roomThreadWorking(groupId: string, threadId: string): boolean;
  queued?: { direct(botId: string, threadId: string): boolean; room(threadId: string): boolean };
}

export function createWatchedThreads(deps: WatchedThreadsDeps) {
  const { store, coordinator } = deps;
  const queued = deps.queued ?? { direct: hasQueuedSteeredMessages, room: (threadId: string) => queuedChannelSends(threadId) > 0 };

  /** As list_threads and session_search let `watcher` see it: its own thread, one it opened on a teammate (or one a Chief
   * of Staff tidies), or a thread of a room it is in. `shown` is the turn's own rule for which conversations it may see. */
  function find(watcher: BotRecord, threadId: string, shown: (threadId: string) => boolean): Found | null {
    if (!shown(threadId)) return null;
    const own = store.taskByThread(watcher.id, threadId);
    if (own) return { room: false, ownerId: watcher.id, task: own };
    for (const peer of reachablePeers(store.bots, watcher)) {
      const task = store.taskByThread(peer.id, threadId);
      const opener = task?.openedBy;
      if (task && opener && (opener.botId === watcher.id || chiefTidies(watcher, task, store.bot(opener.botId), peer))) return { room: false, ownerId: peer.id, task };
    }
    const group = recallRooms(store.groups, watcher, deps.roomFeedsBot).get(threadId);
    if (!group) return null;
    const task = store.groupTaskByThread(group.id, threadId);
    return { room: true, group, title: task?.title ?? group.name, archived: task?.archivedAt !== undefined };
  }

  /** Security invariant: a thread the bot cannot see reads exactly as one that does not exist. */
  function named(watcher: BotRecord, fromThreadId: string, threadId: string, shown: (threadId: string) => boolean): { threadId: string; title: string } | "self" | null {
    if (threadId === fromThreadId) return "self";
    const found = find(watcher, threadId, shown);
    return found ? { threadId, title: found.room ? found.title : found.task.title } : null;
  }

  /** Waiting on the person (a question or a card) counts as settled: nothing runs there until they answer. A hand-off
   * thread its finished work archived is still watched; one the person archived is not. */
  function busy(watcher: { botId: string }, threadId: string, shown: (threadId: string) => boolean): boolean | undefined {
    const bot = store.bot(watcher.botId);
    const found = bot ? find(bot, threadId, shown) : null;
    if (!found) return undefined;
    if (found.room) {
      if (found.archived) return undefined;
      const groupId = found.group.id;
      return deps.roomThreadWorking(groupId, threadId) || queued.room(threadId)
        || coordinator.active().some((node) => node.groupId === groupId && node.threadId === threadId && !ENDED.has(node.status) && !(node.status === "waiting" && node.cards?.length));
    }
    if (found.task.archivedAt !== undefined && !archivedOnResult(found.task)) return undefined;
    return deps.threadBusy(found.ownerId, threadId) || queued.direct(found.ownerId, threadId)
      || coordinator.activeDirect(threadId, true) || coordinator.awaitingTeammateThreads().has(threadId);
  }

  return { named, busy };
}
