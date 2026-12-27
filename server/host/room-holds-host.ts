// The line a group chat shows where a bot would have answered: held in that group by someone's words, or paused.
import type { BotHolds } from "./bot-holds.ts";
import { heldMemberLine, rememberHeldMessage } from "../room-holds.ts";
import { type BotRecord, roomResponders, type Store } from "../store.ts";

export function createHeldLines(deps: {
  store: Pick<Store, "group" | "patchGroup" | "appendMessage" | "activePath" | "bot">;
  holds: Pick<BotHolds, "roomLine">;
  language(threadId: string): string | undefined;
}) {
  const { store } = deps;
  const from = (bot: BotRecord) => ({ botId: bot.id, name: bot.name, color: bot.color });

  /** Once for every message that names it; for one that names nobody, once until it has said something else. */
  function notePaused(groupId: string, threadId: string, bot: BotRecord): void {
    const said = deps.holds.roomLine(bot.id, deps.language(threadId)), group = store.group(groupId);
    if (!said || !group) return;
    const name = `notice: ${said}`, path = store.activePath(threadId), asked = path.findLastIndex((message) => message.role === "user" && message.kind === "text");
    if (path.slice(asked + 1).some((message) => message.from?.botId === bot.id && message.tool?.name === name)) return;
    const members = group.memberIds.flatMap((id) => store.bot(id) ?? []);
    const names = (text: string | undefined) => roomResponders(text ?? "", members, { kind: "mentions" }).some((one) => one.id === bot.id);
    const named = names(path[asked]?.text) || names(path.findLast((message) => message.kind === "text")?.text);
    if (!named && (group.defaultResponder.kind === "auto" || path.findLast((message) => message.from?.botId === bot.id)?.tool?.name === name)) return;
    store.appendMessage(threadId, { role: "bot", kind: "activity", from: from(bot), tool: { name, ok: false } });
  }

  return (groupId: string, threadId: string, bot: BotRecord, messageId: string | undefined): void => {
    const group = store.group(groupId), hold = group?.holds?.[bot.id];
    if (!group || !hold) return notePaused(groupId, threadId, bot);
    const heldMessages = messageId ? rememberHeldMessage(group.heldMessages, bot.id, { threadId, messageId }) : group.heldMessages;
    store.patchGroup(groupId, {
      ...(heldMessages !== group.heldMessages ? { heldMessages } : {}),
      ...(hold.noted ? {} : { holds: { ...group.holds, [bot.id]: { ...hold, noted: true } } }),
    });
    if (hold.noted) return;
    store.appendMessage(threadId, { role: "bot", kind: "activity", from: from(bot), tool: { name: heldMemberLine(bot.name, deps.language(threadId)), ok: false } });
  };
}
