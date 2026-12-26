import { isLinkedId } from "../bot-link/protocol.ts";
import type { HandoffView, RoomAddress } from "../coordinator.ts";
import { departmentWallRefusal, peerAllowed, reachRefusal, teamRuleRefusal, type LookedAfterBy } from "../peer-roster.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import type { PersonalReach } from "./personal-reach.ts";

export interface RoomAccessDeps {
  store: Store;
  /** The person a conversation is private to on a Team Cloud; null elsewhere. */
  privateTo?(threadId: string): string | null;
  lookedAfterBy?: LookedAfterBy;
  /** A person's own MausBot reaching the bots they may chat with (personal-reach.ts). */
  personalReach?(): Pick<PersonalReach, "carries" | "refusal">;
}

/** Security: what is said in a Team Cloud member's private chat never reaches a room. */
export const PRIVATE_CHAT_ROOM_WRITE = "This is a private chat, and nothing said here goes into a room, where others would read it. Hand the work to the bot directly (leave group_id out), or tell the person what you wanted to post so they can post it themselves.";

/** The one copy of "may this bot speak into this room". Every caller — the bot's post_to_room tool, a
 *  webhook's room delivery — maps these problems to its own audience's wording; none adds a rule. */
export type RoomTalksVerdict =
  | { ok: true }
  | { ok: false; problem: "dm" }
  | { ok: false; problem: "not-member" }
  | { ok: false; problem: "private" }
  | { ok: false; problem: "setup" };

const NOT_A_MEMBER = "The addressed agent isn't a member of this room; work sent to it again goes to it directly, in a thread of its own";
const LEFT_THE_ROOM = "The addressed agent is no longer a member of this room, so its room job stopped; work sent to it again goes to it directly, in a thread of its own";

export function createRoomAccess({ store, privateTo = () => null, lookedAfterBy, personalReach }: RoomAccessDeps) {
  // Security: the department rule limits a bot's own hand-offs, except to a fellow member of a room people put them both in.
  // The team's own rules from its admin portal hold in a room too.
  function reachProblem(from: BotRecord, bot: BotRecord, parent: Pick<HandoffView, "threadId">, node: Pick<HandoffView, "threadId"> & Partial<Pick<HandoffView, "id" | "origin" | "groupId">>): string | undefined {
    const ruled = teamRuleRefusal(from, bot);
    if (ruled) return ruled;
    const together = node.groupId ? store.group(node.groupId)?.memberIds.includes(from.id) === true : false;
    if (peerAllowed(from, bot)) return together ? undefined : departmentWallRefusal(from, bot) ?? undefined;
    const personal = personalReach?.();
    if (personal?.carries(from, bot, parent.threadId, node)) return undefined;
    return personal?.refusal(from, bot, parent.threadId) ?? reachRefusal(from, bot, lookedAfterBy)!;
  }
  function roomRootProblem(node: Pick<HandoffView, "groupId" | "threadId" | "botId">): string | undefined {
    const group = node.groupId ? store.group(node.groupId) : undefined;
    const bot = store.bot(node.botId);
    if (!bot || bot.hidden) return "The addressed agent no longer exists";
    if (!group || !(group.dm ? group.threadId === node.threadId : store.groupTaskByThread(group.id, node.threadId))) return "Destination room task no longer exists";
    if (!group.memberIds.includes(bot.id)) return "The addressed agent is no longer a member of this room";
    return undefined;
  }
  function roomHandoffProblem(node: Pick<HandoffView, "groupId" | "threadId" | "botId"> & Partial<Pick<HandoffView, "kind" | "id" | "origin">>, parent?: Pick<HandoffView, "groupId" | "threadId" | "botId">): string | undefined {
    // A bot of the person's other place is no record here: whether it can be reached is the link's to say.
    if (isLinkedId(node.botId)) return undefined;
    const group = node.groupId ? store.group(node.groupId) : undefined;
    const bot = store.bot(node.botId);
    if (!bot || bot.hidden) return "The addressed agent no longer exists";
    if (node.groupId && (!group || group.dm || !store.groupTaskByThread(group.id, node.threadId))) return "Destination room task no longer exists";
    if (!node.groupId && !store.taskByThread(bot.id, node.threadId)) return "Destination bot task no longer exists";
    if (group && parent && privateTo(parent.threadId)) return PRIVATE_CHAT_ROOM_WRITE;
    if (group && roomSetupPending(group)) return "Destination room setup is unfinished";
    if (group && !group.memberIds.includes(bot.id)) return NOT_A_MEMBER;
    // A room job in a thread of its own still answers to its room: a member who left it stops.
    const laneThread = laneRoomThread(node);
    const laneRoom = laneThread ? store.groupByThread(laneThread) : undefined;
    if (laneRoom && !laneRoom.dm && !laneRoom.memberIds.includes(bot.id)) return LEFT_THE_ROOM;
    // Work the person's other place handed over the link has no sender here to check: the link itself admits it.
    if (parent && !isLinkedId(parent.botId)) {
      const from = store.bot(parent.botId);
      const source = parent.groupId ? store.group(parent.groupId) : undefined;
      if (!from || from.hidden || (parent.groupId ? !source || !source.memberIds.includes(from.id) || !store.groupTaskByThread(source.id, parent.threadId) : !store.taskByThread(from.id, parent.threadId))) return "Source membership or task was removed";
      if (source && group && source.id === group.id && parent.threadId !== node.threadId) return "Same-room work must stay in the originating conversation";
      // A bot's own thread (start_thread's report_back) is no teammate: its teammate list never names itself.
      if (!(from.id === bot.id && !node.groupId)) {
        const refused = reachProblem(from, bot, parent, node);
        if (refused) return refused;
      }
    }
  }

  /** Security: work addressed into a room for a bot outside it goes to that bot directly, in a thread of its own, so
   *  the room's readers never change. A private chat and an unfinished room keep their refusals. */
  function roomHandoffTarget(node: RoomAddress, parent?: Pick<HandoffView, "threadId">): RoomAddress {
    const group = node.groupId ? store.group(node.groupId) : undefined;
    const bot = store.bot(node.botId);
    if (!group || group.dm || !bot || bot.hidden || group.memberIds.includes(bot.id)) return node;
    if ((parent && privateTo(parent.threadId)) || roomSetupPending(group)) return node;
    return { botId: bot.id, threadId: bot.threadId };
  }

  function laneRoomThread(n: Pick<HandoffView, "botId" | "threadId" | "groupId">): string | undefined {
    if (n.groupId) return undefined;
    const opener = store.taskByThread(n.botId, n.threadId)?.openedBy;
    return opener?.kind === "work" && opener.roomLane && opener.threadId && store.groupByThread(opener.threadId) ? opener.threadId : undefined;
  }

  /** `fromThreadId`: the conversation a bot speaks from; a webhook speaks from none. */
  function roomTalks(bot: { id: string }, group: GroupRecord, fromThreadId?: string): RoomTalksVerdict {
    if (group.dm) return { ok: false, problem: "dm" };
    if (!group.memberIds.includes(bot.id)) return { ok: false, problem: "not-member" };
    if (fromThreadId !== undefined && privateTo(fromThreadId)) return { ok: false, problem: "private" };
    if (roomSetupPending(group)) return { ok: false, problem: "setup" };
    return { ok: true };
  }

  function roomSetupPending(group: GroupRecord): boolean {
    const hasMarker =
      Object.prototype.hasOwnProperty.call(group, "setupCompletedAt") ||
      Object.prototype.hasOwnProperty.call(group, "setupSkippedAt");
    return (
      !group.dm &&
      hasMarker &&
      group.setupCompletedAt == null &&
      group.setupSkippedAt == null &&
      store.newestMessageId(group.threadId) === undefined
    );
  }

  return { roomRootProblem, roomHandoffProblem, roomHandoffTarget, roomSetupPending, roomTalks, laneRoomThread };
}
