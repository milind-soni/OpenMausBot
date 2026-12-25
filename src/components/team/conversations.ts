import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import type { Bot, Task } from "@/state/store";
import { ownChatStarted } from "@/state/team-chats";
import { sideOfThread, teamsBot, teamThreadOf } from "@/state/team-side";
import { MAIN_THREAD_TITLE, SHARED_CHAT_TITLE } from "../../../shared/wire";
import { isArchived, threadRecency } from "../SidebarThreadRow";
import { openTabId } from "../thread-tabs";

/** The most a menu lists of the person's own conversations, and of the ones others shared. */
const OWN = 5, OTHERS = 3;
const UNTITLED = "New thread";
const FACTORY_TITLES = [MAIN_THREAD_TITLE, SHARED_CHAT_TITLE];

export const spokenIn = (task: Pick<Task, "createdAt" | "updatedAt">) => threadRecency(task) > task.createdAt;

/** What a conversation is called. The main chat of a bot nobody shares is neither shared nor private. */
export const conversationName = (task: Pick<Task, "title" | "createdAt" | "updatedAt">): string => {
  if (FACTORY_TITLES.includes(task.title)) return t("teamChat.main");
  if (task.title && task.title !== UNTITLED) return localizedTaskTitle(task.title);
  return t(spokenIn(task) ? "teamChat.untitled" : "botPanel.conversations.new");
};

/** Whose a conversation with a bot is to the person here: their own, whoever else they let read it; one that someone else
 * shared; or the chat the bot has with everybody. Null for one that nobody lists. */
export function conversationKind(bot: Bot, task: Task): "own" | "shared" | "everyone" | null {
  if (sideOfThread(bot, task.threadId) === "me" || (ownChatStarted(task.threadId) && !task.sharedChat)) return "own";
  if (task.threadId === teamThreadOf(bot)) return teamsBot(bot) ? "everyone" : "own";
  return task.shared === true ? "shared" : null;
}

/** Whether the conversation on screen is this person's to change. */
export function ownConversationOpen(bot: Bot): boolean {
  const open = openTabId(bot), task = bot.tasks?.find((each) => each.threadId === open);
  return task ? conversationKind(bot, task) === "own" : sideOfThread(bot, open) === "me";
}

/** Whether a conversation others read too is still for this person: one they started, or one shared with them by name. */
export const sharedForPerson = (task: Task | undefined): boolean => task?.shared === true && (Boolean(task.sharedWith) || ownChatStarted(task.threadId));

/** Who else reads a conversation that is not the person's alone, in a word or two beside the bot's name. */
export function readersOf(task: Pick<Task, "shared" | "sharedWith" | "sharedChat"> | undefined): string {
  if (task?.sharedWith) return t("teamChat.sharedWith", { name: task.sharedWith.name });
  return t(task?.shared && !task.sharedChat ? "teamChat.shared" : "task.sharedChat");
}

const newestFirst = (a: Task, b: Task) => threadRecency(b) - threadRecency(a);
const of = (bot: Bot, kind: ReturnType<typeof conversationKind>) => (bot.tasks ?? []).filter((task) => conversationKind(bot, task) === kind);

/** The newest few, with the one on screen among them however old it is. */
function newest(tasks: Task[], count: number, open: string): Task[] {
  const all = [...tasks].sort(newestFirst), current = all.findIndex((task) => task.threadId === open);
  return current < count ? all.slice(0, count) : [...all.slice(0, count - 1), all[current]!];
}

/** Where a bot's menu leads: this person's own conversations with it, then the ones others shared and the chat everybody
 * has. Nothing when the only conversation is the one on screen. */
export function chatMenuPlaces(bot: Bot): { own: Task[]; shared: Task[] } {
  const open = openTabId(bot);
  const listed = (task: Task) => task.threadId === open
    || (!task.routineRunId && !task.openedBy && !task.closedBy && !isArchived(task) && (Boolean(bot.defaultBot) || spokenIn(task)));
  const own = newest(of(bot, "own").filter(listed), OWN, open), shared = [...newest(of(bot, "shared").filter(listed), OTHERS, open), ...of(bot, "everyone")];
  return [...own, ...shared].some((task) => task.threadId !== open) ? { own, shared } : { own: [], shared: [] };
}

/** Every conversation with the bot this person can open, the newest first, closed and put away ones too, and last the chat
 * everybody has. */
export function botConversations(bot: Bot): Task[] {
  const open = openTabId(bot);
  const listed = (task: Task) => task.threadId === open || (!task.routineRunId && (Boolean(bot.defaultBot) || Boolean(task.openedBy) || spokenIn(task)));
  return [...[...of(bot, "own"), ...of(bot, "shared")].filter(listed).sort(newestFirst), ...of(bot, "everyone")];
}

export function hasOlderConversations(bot: Bot): boolean {
  const open = openTabId(bot), { own, shared } = chatMenuPlaces(bot), listed = new Set([...own, ...shared].map((task) => task.threadId));
  return botConversations(bot).some((task) => task.threadId !== open && !listed.has(task.threadId));
}
