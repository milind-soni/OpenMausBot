import { panelBesideNext } from "./fork-panel";
import { notificationTrayPinned } from "@/lib/notification-preferences";
import { newestWaitingHandoff } from "@/lib/handoff";
import { openPersonWait, overtakenQuestions, restingOnPerson } from "../../shared/person-wait";
import { visibleMessages } from "./snapshot-navigation";
import { leavesRunsOut } from "./held-runs";
import { reopenUnsentNewChat } from "./new-chat";
import type { Action, AppState, Bot } from "./store";
import { openOwnTeamChat, teamChats } from "./team-chats";
import { teamThreadToOpen } from "./team-side";
import { openFeedThread, roomFeedShows, type FeedRoom } from "@/lib/room-feed";

interface NotificationThreadOwner extends Partial<FeedRoom> {
  id: string;
  threadId: string;
  mainThreadId?: string;
  tasks?: Array<RowThread>;
}

type RowThread = { threadId: string; activity?: string; unread?: boolean; busy?: boolean; routineRunId?: unknown; archivedAt?: unknown; updatedAt?: number; createdAt?: number };

interface NotificationRoutingState {
  bots: NotificationThreadOwner[];
  groups: NotificationThreadOwner[];
}

export function visibleNotificationThread(
  state: NotificationRoutingState & Pick<AppState, "activeView" | "selectedId" | "forkPanel"> & Partial<Pick<AppState, "config" | "skillsFinder">>,
  threadId?: string,
): string | null {
  if (state.skillsFinder) return null;
  if (threadId && state.forkPanel?.threadId === threadId) return threadId;
  if (state.activeView !== "chat") return null;
  const room = state.groups.find((candidate) => candidate.id === state.selectedId);
  if (room && roomFeedShows(state.config, room)) return null;
  return state.bots.find((candidate) => candidate.id === state.selectedId)?.threadId ?? room?.threadId ?? null;
}

export function botOpensTo(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean): string {
  return !threadsShown && bot.mainThreadId && bot.tasks?.some((task) => task.threadId === bot.mainThreadId)
    ? bot.mainThreadId : bot.threadId;
}

export function awayFromMainThread(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean): boolean {
  return !threadsShown && botOpensTo(bot, false) !== bot.threadId;
}

/** On a team's Cloud, the bot's conversation on the side the sidebar shows: the person's own with it under "Just me", its
 * shared chat under "Team". */
export function openBot(
  dispatch: (action: Action) => void,
  bot: BotDestination,
  threadsShown: boolean,
) {
  openBotDestination(dispatch, bot, threadsShown, (threadId, switchTask) => {
    if (switchTask) openBotThread(dispatch, bot, threadId, threadsShown);
    else dispatch({ type: "select", id: bot.id });
  });
}

type BotDestination = Pick<NotificationThreadOwner, "id" | "threadId" | "mainThreadId" | "tasks"> & { yourAccess?: string };
type BotRow = BotDestination & Partial<Pick<Bot, "activity" | "busy" | "messages" | "activeLeafId" | "hasMore" | "switchingTo" | "projects">>;

/** On a team, opens through `open` the conversation clicking this bot opens there: its shared chat, or the person's own
 * with it, made when there is none. True when it opened one, or will once the session says which conversations are
 * theirs. False anywhere else, and for a bot this person can only view and has no conversation of their own with. */
function openTeamDestination(dispatch: (action: Action) => void, bot: BotDestination, open: (threadId: string) => void): boolean {
  const shared = teamThreadToOpen(bot, teamChats());
  if (shared) { open(shared); return true; }
  return openOwnTeamChat(dispatch, bot, open);
}

function openBotDestination(
  dispatch: (action: Action) => void,
  bot: BotDestination,
  threadsShown: boolean,
  open: (threadId: string, switchTask: boolean) => void,
) {
  if (openTeamDestination(dispatch, bot, (threadId) => open(threadId, true))) return;
  const opened = botOpensTo(bot, threadsShown);
  open(opened, opened !== bot.threadId);
}

const markRank = (task: RowThread): number | null => {
  if (task.routineRunId) return null;
  if (task.activity === "waiting-on-you") return 0;
  if (task.archivedAt !== undefined) return null;
  if (task.unread) return 1;
  return task.busy || task.activity === "working" ? 2 : null;
};

/** The thread a bot's row or tile is marked for: what waits on the person, then an unread reply, then work under way. The
 * thread the bot opens to wins a tie, then the newest. Null when the row has no mark. */
export function markedThread(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean): string | null {
  const home = botOpensTo(bot, threadsShown);
  const stamp = (task: RowThread) => task.updatedAt ?? task.createdAt ?? 0;
  const marked = (bot.tasks ?? []).flatMap((task) => { const rank = markRank(task); return rank === null ? [] : [{ task, rank }]; })
    .sort((a, b) => a.rank - b.rank || Number(b.task.threadId === home) - Number(a.task.threadId === home) || stamp(b.task) - stamp(a.task));
  return marked[0]?.task.threadId ?? null;
}

/** Of a bot's own conversations, the one its row opens: the thread its mark is about, unless that is the one the bot opens
 * to, or with the bot on screen the very thread it shows; else the one the bot opens to. No mark counts on a team, where
 * a bot's row is the person's own chat. */
export function botRowThread(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean, onScreen: boolean): string {
  const home = botOpensTo(bot, threadsShown);
  const marked = teamChats() ? null : markedThread(bot, threadsShown);
  return !marked || marked === home || (onScreen && marked === bot.threadId) ? home : marked;
}

/** The conversation a bot's menu opens in a window of its own: the one a switch of the bot is still going to, which the
 * sidebar already marks as current; else of the bot's own conversations, the one its row opens. On a team, where the row
 * opens the person's chat with the bot, the window opens the conversation the bot is on. */
export function botWindowThread(bot: BotRow, threadsShown: boolean, onScreen: boolean): string {
  if (bot.switchingTo !== undefined) return bot.switchingTo;
  return teamChats() ? bot.threadId : botRowThread(bot, threadsShown, onScreen);
}

/** A click on a bot's row or tile opens its blank chat when a message sent there still waits to be sent, else the thread its
 * mark is about; with neither, or with the bot already on screen, the bot as ever. Every other way into a bot is `openBot`. On a team a bot's row is the person's own chat. */
export function openBotRow(
  dispatch: (action: Action) => void,
  bot: BotRow,
  threadsShown: boolean,
  onScreen: boolean,
) {
  if (!onScreen && reopenUnsentNewChat(dispatch, bot)) return;
  const open = (threadId: string, switchTask: boolean) => openBotThreadFocused(dispatch, bot, threadId, threadsShown, switchTask);
  const thread = botRowThread(bot, threadsShown, onScreen), home = thread === botOpensTo(bot, threadsShown);
  if (home && openTeamDestination(dispatch, bot, (threadId) => open(threadId, true))) return;
  open(thread, !home || thread !== bot.threadId);
}

export function openTaskRow(dispatch: (action: Action) => void, bot: BotRow, threadId: string) {
  openBotThreadFocused(dispatch, bot, threadId, false, threadId !== bot.threadId);
}

function openBotThreadFocused(dispatch: (action: Action) => void, bot: BotRow, threadId: string, threadsShown: boolean, switchTask: boolean) {
  const waiting = waitingThread(bot, threadId);
  const loaded = threadId === bot.threadId && bot.switchingTo === undefined;
  const messageId = waiting && loaded ? waitingMessageId(bot) : undefined;
  const focusWait = waiting && (switchTask || !loaded || (!messageId && bot.hasMore === true));
  if (switchTask || focusWait) return openBotThread(dispatch, bot, threadId, threadsShown, focusWait);
  dispatch({ type: "select", id: bot.id });
  if (messageId) dispatch({ type: "focusMessage", threadId, messageId });
}

function waitingThread(bot: BotRow, threadId: string): boolean {
  const task = bot.tasks?.find((candidate) => candidate.threadId === threadId);
  return (task ? task.activity : threadId === bot.threadId ? bot.activity : undefined) === "waiting-on-you";
}

/** The wait to focus on the loaded page, or none when older messages remain and the page lacks the selected branch's leaf:
 * such a page would be read as one flat branch, so the caller fetches the whole thread first. */
function waitingMessageId(bot: BotRow): string | undefined {
  if (!bot.messages) return undefined;
  if (bot.hasMore === true && !!bot.activeLeafId && !bot.messages.some((message) => message.id === bot.activeLeafId)) return undefined;
  const path = visibleMessages({ messages: bot.messages, activeLeafId: bot.activeLeafId });
  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  const openWait = task ? task.busy : bot.busy;
  // A running turn's approval still counts; a question the person has written past does not, busy or not.
  return newestWaitingHandoff(path) ?? (openWait ? openPersonWait(path, overtakenQuestions(path, false)) : restingOnPerson(path))?.messageId;
}

/** After a switch to a waiting thread: focuses its wait, or, when the page that came back does not reach it (or lacks the
 * selected branch's leaf) and older messages remain, sends `loadWhole` a switch that fetches the whole thread once and looks again. */
export function focusSwitchedWait(dispatch: (action: Action) => void, state: AppState, botId: string, threadId: string, loadWhole?: (action: Action) => void): void {
  if (state.selectedId !== botId || state.activeView !== "chat" || (state.forkPanel && !state.forkPanel.beside)) return;
  const bot = state.bots.find((candidate) => candidate.id === botId && candidate.threadId === threadId);
  if (!bot || !waitingThread(bot, threadId)) return;
  const messageId = waitingMessageId(bot);
  if (messageId) dispatch({ type: "focusMessage", threadId, messageId });
  else if (bot.hasMore === true) loadWhole?.({ type: "switchTask", botId, threadId, whole: true, focusWait: true });
}

/** With threads hidden the switch alone selects the bot, so the thread left behind keeps its unread mark. */
export function openBotThread(
  dispatch: (action: Action) => void,
  bot: Pick<NotificationThreadOwner, "id" | "threadId">,
  threadId: string,
  threadsShown: boolean,
  focusWait = false,
  sidebar: "reveal" | "preserve" = "reveal",
) {
  if (threadsShown || threadId === bot.threadId) dispatch({ type: "select", id: bot.id, ...(threadId !== bot.threadId ? { keepPanel: true } : {}) });
  dispatch({ type: "switchTask", botId: bot.id, threadId, ...(focusWait ? { focusWait: true } : {}), ...(sidebar === "preserve" ? { preserveSidebar: true } : {}) });
}

/** A hand-off's chip for work in a room: the thread it names while the room still has it, else the room. */
export function openRoomThread(dispatch: (action: Action) => void, comm: { groupId: string; threadId?: string }, groups: readonly NotificationThreadOwner[]) {
  dispatch({ type: "select", id: comm.groupId });
  const room = groups.find((candidate) => candidate.id === comm.groupId);
  if (comm.threadId && room?.tasks?.some((task) => task.threadId === comm.threadId)) dispatch({ type: "switchGroupTask", groupId: comm.groupId, threadId: comm.threadId });
}

export function prepareThreadSwitch(state: AppState, action: Extract<Action, { type: "switchTask" }>): AppState {
  const { botId, threadId, preserveSidebar } = action;
  const next = dropPendingSwitch(closeTrayUnlessShown(state, botId, threadId), botId);
  const { [threadId]: _old, ...backgroundThreadEvents } = next.backgroundThreadEvents;
  return {
    ...next,
    backgroundThreadEvents,
    selectedId: botId,
    forkPanel: panelBesideNext(state, botId, threadId),
    activeView: "chat",
    ...threadReveal(next, threadId, preserveSidebar),
  };
}

export function threadReveal(state: AppState, threadId: string | null, preserveSidebar = false) {
  if (threadId === null) return { revealThread: null };
  if (preserveSidebar) return { revealThread: null, preserveFolderFor: threadId };
  const nonce = state.revealNonce + 1;
  return { preserveFolderFor: undefined, revealNonce: nonce, revealThread: { threadId, nonce } };
}

export interface ThreadTarget {
  botId: string;
  threadId: string;
}

interface ThreadOpeningState extends NotificationRoutingState, Partial<Pick<AppState, "config">> {
  bots: Array<NotificationThreadOwner & { name: string; threadCounts?: Bot["threadCounts"] }>;
}

/** The one way a click on a bot's message reaches its thread, wherever the thread is and whoever started it: a room's, or
 * any bot's own. A thread that is gone says so on its bot, never silently on some other chat. One the bot's list may only
 * have left out is asked for by opening it: the server answers with it, or says it is gone and the switch says so. */
export function openThread(
  dispatch: (action: Action) => void,
  target: ThreadTarget,
  state: ThreadOpeningState,
  threadsShown: boolean,
  sidebar: "reveal" | "preserve" = "reveal",
): boolean {
  const owns = (owner: NotificationThreadOwner) =>
    owner.threadId === target.threadId || (owner.tasks ?? []).some((task) => task.threadId === target.threadId);
  // A room notification carries the asker bot with the room's thread id; switching the bot to it would 404.
  const named = state.bots.find((candidate) => candidate.id === target.botId);
  const group = state.groups.find(owns), owner = group ? undefined : state.bots.find(owns) ?? (leavesRunsOut(named) ? named : undefined);
  if (group) {
    dispatch({ type: "select", id: group.id });
    if (roomFeedShows(state.config, group)) dispatch(openFeedThread(group.id, target.threadId));
    else if (group.threadId !== target.threadId) dispatch({ type: "switchGroupTask", groupId: group.id, threadId: target.threadId });
  } else if (owner) openBotThread(dispatch, owner, target.threadId, threadsShown, false, sidebar);
  else if (named) openBot(dispatch, named, threadsShown);
  dispatch({ type: "revealThread", threadId: sidebar === "preserve" ? null : target.threadId });
  if (group || owner) return true;
  dispatch({ type: "notice", notice: { kind: "thread-gone", botName: named?.name ?? null } });
  return false;
}

type NotificationTray = Pick<AppState, "notificationsOpen" | "notificationsPinned">;

export function closeUnpinnedTray<T extends NotificationTray>(state: T): T {
  return state.notificationsOpen && !state.notificationsPinned ? { ...state, notificationsOpen: false } : state;
}

export function dropPendingSwitch(state: AppState, botId: string, failedThread?: string): AppState {
  const pending = state.bots.find((bot) => bot.id === botId)?.switchingTo;
  if (!pending || (failedThread && failedThread !== pending)) return state;
  const { [pending]: _discarded, ...backgroundThreadEvents } = state.backgroundThreadEvents;
  const bots = state.bots.map((bot) => (bot.id === botId ? { ...bot, switchingTo: undefined } : bot));
  const back = failedThread && state.selectedId === botId ? bots.find((bot) => bot.id === botId)?.threadId : undefined;
  return { ...state, backgroundThreadEvents, bots, ...(back && state.forkPanel?.beside ? { forkPanel: panelBesideNext(state, botId, back) } : {}) };
}

/** Opening the chat already on screen is not leaving it. */
export function closeTrayUnlessShown(state: AppState, id: string, threadId: string): AppState {
  const chat = [...state.bots, ...state.groups].find((candidate) => candidate.id === id);
  const shownThreadId = chat && "switchingTo" in chat ? chat.switchingTo ?? chat.threadId : chat?.threadId;
  const shown = state.activeView === "chat" && id === state.selectedId && shownThreadId === threadId;
  return shown ? state : closeUnpinnedTray(state);
}

export function withRememberedTrayPin<T extends NotificationTray>(state: T): T {
  return notificationTrayPinned() ? { ...state, notificationsPinned: true } : state;
}
