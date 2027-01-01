import type { ResolvedSender } from "../../shared/wire.ts";
import { isPersonsLine, readChats, type DreamSource } from "../memory-dream.ts";
import type { Material, SuggestionChat } from "./types.ts";

const MAX_CHATS = 20;
const CHAT_BYTES = 4_000;
const TOTAL_BYTES = 40_000;
const REPLY_CHARS = 400;
const REPORT_CHARS = 4_000;
const CITED_CHARS = 12_000;

/** A routine's result as it was posted, and the message that holds it. */
export interface Report { botId: string; threadId: string; messageId: string; text: string; at: number }
type Line = ReturnType<DreamSource["activePath"]>[number] & { automated?: unknown };
type IsOwner = (sender: ResolvedSender | undefined) => boolean;

/** Typed by the owner: a check-back's or a routine's own line has no sender either. */
export const isOwnersLine = (message: Line, isOwner: IsOwner): boolean => !message.automated && isPersonsLine(message, isOwner);

/** Someone other than the owner wrote it. A line an automation sent in is nobody's; a teammate's ask may carry a guest's words. */
export const isOthersLine = (message: Line, isOwner: IsOwner): boolean =>
  message.role === "user" && !message.automation && !(message.automated && !message.peerAsk) && !isOwnersLine(message, isOwner);

/** Security invariant: the chats without what others put in them, which is their lines, the bot's answers to them, what a
 * webhook posted, and every title, since anyone who may chat may rename one. */
function ownersChats(source: DreamSource, botId: string, options: Omit<Parameters<typeof readChats>[2], "isOwner"> & { isOwner: IsOwner }): SuggestionChat[] {
  const own: DreamSource = {
    tasks: (id) => source.tasks(id),
    activePath: (threadId) => {
      let others = false;
      return source.activePath(threadId).filter((message: Line) => {
        if (message.role !== "user") return !others && !message.webhookPost;
        if (message.automated && !message.peerAsk) return false;
        others = isOthersLine(message, options.isOwner);
        return true;
      });
    },
  };
  return readChats(own, botId, options).map(({ threadId, lines }) => ({ botId, threadId, lines, ...lastOf(source, threadId) }));
}

/** One chat as a writing step reads it, or none. */
export const ownersChat = (source: DreamSource, botId: string, threadId: string, isOwner: IsOwner): SuggestionChat[] => ownersChats(source, botId, {
  since: 0, allow: (id) => id === threadId, isOwner,
  maxChats: 1, chatBytes: CHAT_BYTES, totalBytes: CHAT_BYTES, replyChars: REPLY_CHARS, newestReplyChars: CITED_CHARS, keepNewestAsk: true,
});

const lastOf = (source: DreamSource, threadId: string): Pick<SuggestionChat, "lastMessageId"> => {
  const lastMessageId = source.activePath(threadId).at(-1)?.id;
  return lastMessageId ? { lastMessageId } : {};
};

export const isReport = (chat: SuggestionChat): boolean => chat.lines[0]?.by === "routine";
const reportLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);
const size = (chat: SuggestionChat) => chat.lines.reduce((sum, line) => sum + Buffer.byteLength(line.text), 0);

/** What one look reads: the bots of one AI account only, newest chat first. */
export function lookMaterial(source: DreamSource, bots: readonly { id: string; instanceId: string }[], instanceId: string, options: {
  since: number;
  allow(botId: string, threadId: string): boolean;
  isOwner: IsOwner;
  reports: readonly Report[];
}): Material {
  const ids = new Set(bots.filter((bot) => bot.instanceId === instanceId).map((bot) => bot.id));
  const found: { at: number; chat: SuggestionChat }[] = [];
  for (const botId of ids) {
    const askedAt = new Map(source.tasks(botId).map((task) => [task.threadId, task.askedAt ?? 0]));
    const chats = ownersChats(source, botId, {
      since: options.since, allow: (threadId) => options.allow(botId, threadId), isOwner: options.isOwner,
      maxChats: MAX_CHATS, chatBytes: CHAT_BYTES, totalBytes: TOTAL_BYTES, replyChars: REPLY_CHARS, keepNewestAsk: true,
    });
    for (const chat of chats) found.push({ at: askedAt.get(chat.threadId)!, chat });
  }
  for (const { botId, threadId, messageId, text, at } of options.reports) {
    if (!ids.has(botId)) continue;
    const line = reportLine(text, REPORT_CHARS);
    if (line) found.push({ at, chat: { botId, threadId, lines: [{ id: messageId, by: "routine", text: line, at }], ...lastOf(source, threadId) } });
  }
  const chats: SuggestionChat[] = [];
  let total = 0;
  for (const { chat } of found.sort((a, b) => b.at - a.at)) {
    total += size(chat);
    if (total > TOTAL_BYTES) break;
    chats.push(chat);
  }
  return { instanceId, chats };
}

/** What the writing step reads: only the cited chats, re-read now, so one bot's chat cannot reach another's suggestion.
 * A cited routine's result brings its own chat along, when the look read that too: what the person wants done about it is said there. */
export function citedMaterial(source: DreamSource, material: Material, chats: readonly number[], options: {
  isOwner: IsOwner;
  reports: readonly Report[];
}): Material {
  const besides = (index: number) => {
    const report = material.chats[index];
    return report && isReport(report) ? material.chats.flatMap((chat, i) => (chat.threadId === report.threadId && !isReport(chat) ? [i] : [])) : [];
  };
  return {
    instanceId: material.instanceId,
    chats: [...new Set(chats.flatMap((index) => [index, ...besides(index)]))].flatMap((index): SuggestionChat[] => {
      const chat = material.chats[index];
      if (!chat) return [];
      // A report keeps the look's lastMessageId, so anything written since still counts as new.
      if (isReport(chat)) {
        const report = options.reports.filter((r) => r.botId === chat.botId && r.threadId === chat.threadId).sort((a, b) => b.at - a.at)[0];
        const text = reportLine(report?.text ?? "", CITED_CHARS);
        return [report && text ? { ...chat, lines: [{ id: report.messageId, by: "routine", text, at: report.at }] } : chat];
      }
      return ownersChat(source, chat.botId, chat.threadId, options.isOwner);
    }),
  };
}
