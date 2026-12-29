import { isServerLine, serverLine } from "../server-lines.ts";
import type { Message } from "../store.ts";
import { refusalReason, type RosterMember } from "../peer-roster.ts";
import { stoppedByPerson } from "./finished-work.ts";

export const WAIT_CARD_CLOSED_REASON = "The card it waited on was replaced or closed";

type Who = { id: string; name: string; color: string };

/** The room a hand-off was addressed to; `here` when it is the conversation the sender speaks from. */
export type AddressedRoom = { id: string; name: string; here: boolean };

/** "room": into the room's conversation; "lane": a thread of the member's own beside the room; "direct": a thread of the
 *  bot's own, which for an addressed room means the bot isn't one of its members. */
export type SentVia = "room" | "lane" | "direct";

const roomWords = (room: AddressedRoom) => room.here ? "this room" : room.name;

export function outsideRoomNote(room: AddressedRoom | undefined, via: SentVia): string {
  return room && via === "direct" ? `it isn't in ${roomWords(room)}, so it got this directly: ` : "";
}

/** `language`: the sender's conversation's, where the row is shown. */
export function sentRow(input: { sender: Who; recipient: Who; threadId: string; title?: string; reason?: string; doneWhen?: string; room?: AddressedRoom; via: SentVia; turnId?: string; requestMessageId?: string;
  language?: string; /** The files passed with it, shown as chips. */ attachments?: Message["attachments"] }): Omit<Message, "id" | "at"> {
  const { sender, recipient, threadId, room, via, language } = input;
  const outside = room && via === "direct" ? room : undefined;
  const name = sender.id === recipient.id ? serverLine(language, "server.rooms.openedThread", { title: input.title ?? "" })
    : outside ? outside.here ? serverLine(language, "server.teammates.sentDirectlyHere", { bot: recipient.name })
    : serverLine(language, "server.teammates.sentDirectly", { bot: recipient.name, room: outside.name })
    : room && !room.here ? serverLine(language, "server.teammates.sentInRoom", { bot: recipient.name, room: room.name })
    : serverLine(language, "server.teammates.sent", { bot: recipient.name });
  return {
    role: "bot", kind: "activity",
    from: { botId: sender.id, name: sender.name, color: sender.color },
    tool: {
      name,
      ok: true, ...(input.reason ? { output: input.reason } : {}),
    },
    ...(input.doneWhen ? { doneWhen: input.doneWhen } : {}),
    ...(via === "direct" && !room && input.turnId && input.requestMessageId ? { requestMessageId: input.requestMessageId } : {}),
    ...(room && via === "room" ? {} : { spawn: input.turnId ? { turnId: input.turnId } : {} }),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(outside ? { sentDirectly: { name: recipient.name, ...(outside.here ? {} : { room: outside.name }) } } : {}),
    ...(room && via === "room"
      ? { comm: { groupId: room.id, threadId, withBotId: recipient.id, withName: recipient.name, withColor: recipient.color } }
      : { threadRef: { botId: recipient.id, threadId, title: input.title ?? serverLine(language, "server.teammates.teammateWork") } }),
  };
}

/** The row a sender's conversation shows when coordinate_bots refused a teammate it may not reach: nothing was sent. */
export function refusedRow(language: string | undefined, sender: Who & RosterMember, target: RosterMember): Omit<Message, "id" | "at"> {
  const reason = refusalReason(sender, target);
  return {
    role: "bot", kind: "activity", from: { botId: sender.id, name: sender.name, color: sender.color },
    tool: { name: serverLine(language, "server.teammates.refused", { bot: target.name }), ok: false },
    handoffRefused: { botId: target.id, name: target.name, ...(reason === "apart" ? {} : { reason }) },
  };
}

/** The row a requester's conversation shows when a teammate's work comes back, in that conversation's language. */
export function teammateResultRow(language: string | undefined, child: { status: string; result: string; groupId?: string; outcome?: string; outcomeDetail?: string }, botName: string | undefined,
  problem: string | null | undefined, roomName: string | undefined): string {
  if (problem) return serverLine(language, "server.teammates.resultWithheld", { problem });
  const bot = botName ?? serverLine(language, "server.teammates.teammate");
  if (child.status === "completed") {
    return child.groupId ? serverLine(language, "server.teammates.repliedInRoom", { bot, room: roomName || serverLine(language, "server.teammates.room") })
      : serverLine(language, "server.teammates.replied", { bot });
  }
  if (stoppedByPerson(child)) return serverLine(language, "server.teammates.stopped", { bot });
  const key = child.status === "failed" ? "server.teammates.failed" : child.status === "cancelled" ? "server.teammates.cancelled" : "server.teammates.other";
  const detail = child.status === "cancelled" && isServerLine("server.teammates.waitCardClosed", child.result)
    ? serverLine(language, "server.teammates.waitCardClosed") : child.result;
  return serverLine(language, key, { bot, status: child.status, detail: detail.split("\n", 1)[0]!.slice(0, 180) });
}
