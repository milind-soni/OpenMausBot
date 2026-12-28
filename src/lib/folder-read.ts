import type { Bot, BotAnnouncement, Group } from "@/state/store";
import { MAX_READ_THREADS } from "../../shared/read-threads.ts";

type FolderBot = Pick<Bot, "id" | "threadId" | "unread" | "tasks">;
type DepartmentBot = FolderBot & Pick<Bot, "section" | "hidden">;
type DepartmentGroup = Pick<Group, "id" | "threadId" | "unread" | "section" | "dm"> & {
  tasks?: Array<Pick<NonNullable<Group["tasks"]>[number], "threadId" | "unread">>;
};

type ReadRequest = (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement; read?: number }>;

export function botUnreadThreadIds(bot: FolderBot): string[] {
  if (!bot.tasks?.length) return bot.unread ? [bot.threadId] : [];
  return bot.tasks
    .filter((task) => task.unread ?? (task.threadId === bot.threadId && bot.unread))
    .map((task) => task.threadId);
}

export function folderUnreadThreadIds(bot: FolderBot, projectId: string): string[] {
  return (bot.tasks ?? [])
    .filter((task) => task.projectId === projectId && (task.unread ?? (task.threadId === bot.threadId && bot.unread)))
    .map((task) => task.threadId);
}

export async function markFolderRead(
  bot: FolderBot,
  projectId: string,
  request: ReadRequest,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  await markThreadsRead(bot.id, folderUnreadThreadIds(bot, projectId), request, onRead);
}

export async function markBotRead(
  bot: FolderBot,
  request: ReadRequest,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  await markThreadsRead(bot.id, botUnreadThreadIds(bot), request, onRead);
}

async function markThreadsRead(
  botId: string,
  threadIds: readonly string[],
  request: ReadRequest,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  const read = (body: { threadId: string; threadIds?: readonly string[] }) => request(`/api/bots/${botId}/read`, { method: "POST", body: JSON.stringify(body) });
  let left = threadIds;
  while (left.length > 1) {
    const listed = left.slice(0, MAX_READ_THREADS);
    // A refused list marks nothing, so one conversation that is gone must not keep the others unread.
    const result = await read({ threadId: listed[0]!, threadIds: listed }).catch(() => null);
    if (!result) break;
    onRead(result.bot);
    // A server without lists marks `threadId` alone and names no number.
    if (result.read === undefined) { left = left.slice(1); break; }
    left = left.slice(listed.length);
  }
  for (const threadId of left) onRead((await read({ threadId })).bot);
}

/** What a department's "Mark all as read" covers: its shown bots, each with every conversation, and its group chats. */
export function departmentUnread(name: string, bots: readonly DepartmentBot[], groups: readonly DepartmentGroup[]): { bots: DepartmentBot[]; groups: DepartmentGroup[] } {
  return {
    bots: bots.filter((bot) => !bot.hidden && (bot.section?.trim() || "") === name && botUnreadThreadIds(bot).length > 0),
    groups: groups.filter((group) => !group.dm && group.section === name && group.unread),
  };
}

/** One request at a time, so a failure keeps every read before it. */
export async function markDepartmentRead(
  unread: { bots: readonly DepartmentBot[]; groups: readonly DepartmentGroup[] },
  request: (path: string, init?: RequestInit) => Promise<{ bot?: BotAnnouncement; group?: Partial<Group> & { id: string } }>,
  onBot: (bot: BotAnnouncement) => void,
  onGroup: (group: Partial<Group> & { id: string }) => void,
): Promise<void> {
  for (const bot of unread.bots) await markBotRead(bot, request as ReadRequest, onBot);
  for (const group of unread.groups) {
    const threadIds = group.tasks?.filter((task) => task.unread).map((task) => task.threadId) ?? [group.threadId];
    for (const threadId of threadIds) {
      const result = await request(`/api/groups/${group.id}/read`, { method: "POST", body: JSON.stringify({ threadId }) });
      if (result.group) onGroup(result.group);
    }
  }
}
