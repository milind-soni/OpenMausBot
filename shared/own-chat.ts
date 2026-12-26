/** What a bot's conversation says of whose it is, as one person on a team is sent it. */
export interface OwnChatTask {
  threadId: string;
  createdAt?: number;
  updatedAt?: number;
  private?: unknown;
  inbox?: unknown;
  routineRunId?: unknown;
  openedBy?: unknown;
  archivedAt?: unknown;
  closedBy?: unknown;
}

/** A person's own conversation: private, open, and opened by a person (not a routine's report or a bot's thread). */
export const isOwnChat = (task: OwnChatTask): boolean =>
  task.private === true && !task.routineRunId && !task.openedBy && !task.archivedAt && !task.closedBy;

const stamp = (task: OwnChatTask) => task.updatedAt ?? task.createdAt ?? 0;

/** The conversation a team bot opens on for one person, of the ones sent to them alone: their inbox where the bot holds
 * it, else the newest they opened (`opened`, where the page has the server's list of those). */
export function ownChatIn<T extends OwnChatTask>(tasks: readonly T[] | undefined, opened?: ReadonlySet<string>): T | undefined {
  const own = (tasks ?? []).filter(isOwnChat);
  const mine = opened ? own.filter((task) => opened.has(task.threadId)) : own;
  return own.find((task) => task.inbox === true) ?? mine.reduce<T | undefined>((newest, task) => (newest && stamp(newest) >= stamp(task) ? newest : task), undefined);
}
