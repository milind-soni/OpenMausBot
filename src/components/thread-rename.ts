import { isNewChatThread } from "@/state/new-chat";
import type { Action, Bot, Group, Task } from "@/state/store";
import { useOptionalStoreRef } from "@/state/store-ref";

export type AttentionEntry =
  | { kind: "bot"; botId: string; task: Pick<Task, "threadId" | "title" | "sharedChat" | "routineRunId"> }
  | { kind: "group"; groupId: string; task: { threadId: string; title: string } };

export function canRenameBotThread(
  bot: Pick<Bot, "yourAccess">,
  task: Pick<Task, "threadId" | "sharedChat" | "routineRunId"> & { draft?: boolean; leaving?: boolean },
): boolean {
  return bot.yourAccess !== "view" && bot.yourAccess !== "none" && task.threadId !== ""
    && !task.sharedChat && !task.draft && !task.leaving && !task.routineRunId && !isNewChatThread(task.threadId);
}

export function canRenameGroupThread(
  group: Pick<Group, "dm" | "memberIds">,
  bots: readonly Pick<Bot, "id" | "yourAccess">[],
  task?: { threadId: string },
): boolean {
  return !group.dm && (task === undefined || task.threadId !== "")
    && !group.memberIds.some((id) => bots.some((bot) => bot.id === id && (bot.yourAccess === "view" || bot.yourAccess === "none")));
}

export function canRenameAttentionThread(
  entry: AttentionEntry,
  bots: readonly Pick<Bot, "id" | "yourAccess">[],
  groups: readonly Pick<Group, "id" | "dm" | "memberIds">[],
): boolean {
  if (entry.kind === "bot") {
    const bot = bots.find((candidate) => candidate.id === entry.botId);
    return Boolean(bot && canRenameBotThread(bot, entry.task));
  }
  const group = groups.find((candidate) => candidate.id === entry.groupId);
  return Boolean(group && canRenameGroupThread(group, bots, entry.task));
}

export function attentionThreadKey(entry: AttentionEntry): string {
  return `${entry.kind}-${entry.kind === "bot" ? entry.botId : entry.groupId}-${entry.task.threadId}`;
}

function renameAttentionAction(entry: AttentionEntry, title: string): Action {
  return entry.kind === "bot"
    ? { type: "renameTask", botId: entry.botId, threadId: entry.task.threadId, title }
    : { type: "renameGroupTask", groupId: entry.groupId, threadId: entry.task.threadId, title };
}

export function useAttentionThreadRename() {
  const store = useOptionalStoreRef();
  if (!store) return null;
  return {
    canRename: (entry: AttentionEntry) => {
      const state = store.state();
      return canRenameAttentionThread(entry, state.bots, state.groups);
    },
    onRename: (entry: AttentionEntry, title: string) => store.dispatch(renameAttentionAction(entry, title)),
  };
}
