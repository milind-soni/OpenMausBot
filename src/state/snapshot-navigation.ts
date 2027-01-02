import { branchLeafFrom, branchPath } from "../../shared/conversation-branch";
import { botShowsUnread } from "@/lib/bot-unread";
import type { Action, AppState, Bot, Group, Message, Task } from "./store";

/** Opens another chat or page: the person's choice, or a notification they pressed. Not `showChat`, which a page that is
 * no longer there sends by itself. */
function opensElsewhere(action: Action): boolean {
  switch (action.type) {
    case "botAdded":
      return !action.preserveSelection;
    case "select": case "newTask": case "switchTask": case "newGroupTask": case "switchGroupTask":
    case "showRoutines": case "showTeamMap": case "showFiles": case "showWebPanel":
    case "showPublishedApps": case "showSkillBurgers": case "showTeamFiles": case "showTeam": case "showTeamBots":
    case "showDirect": case "showAnnouncements":
      return true;
    default:
      return false;
  }
}

/** The Skills window lies over the chats and pages. One opened behind it counts in `left`, for the window to make way; a
 * chat that only changed there (deleted elsewhere, say) does not. */
export function openedBehindSkills(state: AppState, action: Action): AppState {
  if (!state.skillsFinder || !opensElsewhere(action)) return state;
  return { ...state, skillsFinder: { ...state.skillsFinder, left: (state.skillsFinder.left ?? 0) + 1 } };
}

export function advancesSelection(action: Action, state: AppState): boolean {
  switch (action.type) {
    case "toggleComputer":
      return action.open ?? !state.computerOpen;
    case "toggleInspector":
      return action.open ?? !state.inspectorOpen;
    case "toggleActivity":
      return action.open ?? !state.activityOpen;
    case "toggleSettings":
      if (action.botId !== undefined && !state.bots.some(bot => bot.id === action.botId && !bot.hidden)) return false;
      return action.open ?? (action.botId !== undefined || !state.settingsOpen);
    case "openDataResult": case "openSignIn":
      return action.botId !== undefined && state.bots.some(bot => bot.id === action.botId);
    case "showChat": case "showSkills": case "openForkPanel":
      return true;
    default:
      return opensElsewhere(action);
  }
}

export function switchedBot(previous: Bot, snapshot: Bot): Bot {
  return {
    ...previous, ...snapshot,
    computer: snapshot.computer, toolScope: snapshot.toolScope, managedSections: snapshot.managedSections,
    vpsAlias: snapshot.vpsAlias, liveVoice: snapshot.liveVoice, liveOverride: snapshot.liveOverride, newThreadModel: snapshot.newThreadModel,
    threadCounts: snapshot.threadCounts, messages: snapshot.messages ?? [], hasMore: snapshot.hasMore,
    awaitingThreadSnapshot: false, switchingTo: undefined,
  };
}

export function replaySwitchEvents(state: AppState, snapshot: Bot, frames: AppState["backgroundThreadEvents"][string], reduce: (state: AppState, action: Action) => AppState): AppState {
  const snapshotPath = new Set(branchPath(snapshot.messages ?? [], snapshot.activeLeafId).map((message) => message.id));
  let replayedBranch = false;
  for (const frame of frames) {
    if (frame.type === "threadActive") replayedBranch = true;
    if (frame.type === "messageAdded" && snapshotPath.delete(frame.message.id) && replayedBranch
      && frame.message.parentId && frame.message.parentId === state.bots.find((bot) => bot.id === snapshot.id)?.activeLeafId) {
      state = reduce(state, { type: "threadActive", threadId: frame.threadId, activeLeafId: frame.message.id });
    } else state = reduce(state, frame);
  }
  return state;
}

export function reconcileSwitchRead(bot: Bot, atStart: Task | undefined, current: Task | undefined, shown: boolean): Bot {
  const changed = atStart && current && (current.unread !== atStart.unread || current.heldUnread !== atStart.heldUnread ||
    current.lastReadMessageId !== atStart.lastReadMessageId);
  if (!changed && !shown) return bot;
  const tasks = bot.tasks?.map((task) => {
    if (task.threadId !== bot.threadId) return task;
    if (!changed) return { ...task, unread: false };
    return { ...task, unread: current.unread, heldUnread: current.heldUnread, lastReadMessageId: current.lastReadMessageId };
  });
  return { ...bot, tasks, unread: botShowsUnread({ tasks }) };
}

export function switchBotBranch(state: AppState, botId: string, threadId: string, messageId: string): AppState {
  const panel = state.forkPanel;
  if (panel?.kind === "bot" && panel.ownerId === botId && panel.threadId === threadId) {
    return { ...state, forkPanel: { ...panel, activeLeafId: branchLeafFrom(panel.messages, messageId) } };
  }
  return { ...state, bots: state.bots.map((bot) => bot.id === botId && bot.threadId === threadId
    ? { ...bot, activeLeafId: branchLeafFrom(bot.messages, messageId) } : bot) };
}

// One branch per transcript array and leaf: every sidebar row, the composer and the chat ask for it on each store
// change, and an unchanged transcript keeps the same array (so memos keyed on it hold).
const branches = new WeakMap<readonly Message[], { leafId: string; path: Message[] }>();

export function visibleMessages(bot: Pick<Bot, "messages" | "activeLeafId">): Message[] {
  const leafId = bot.activeLeafId;
  if (!leafId) return bot.messages;
  const cached = branches.get(bot.messages);
  if (cached?.leafId === leafId) return cached.path;
  const path = branchPath(bot.messages, leafId);
  if (!path.length) return bot.messages;
  branches.set(bot.messages, { leafId, path });
  return path;
}

type Listed = Pick<Bot, "id" | "hidden">;

/** Where the page goes when it has no conversation to stay on: `home`, the person's own MausBot on a Team Cloud, else the
 * first bot that is not archived. */
export const homeSelection = (bots: readonly Listed[], home: string | undefined): string =>
  (bots.find((bot) => bot.id === home && !bot.hidden) ?? bots.find((bot) => !bot.hidden) ?? bots[0])?.id ?? "";

/** The conversation a snapshot opens on: the one already open when the snapshot still has it, else the one to resume,
 * else `home`. */
export function hydratedSelectedId(selectedId: string, bots: readonly Listed[], groups: readonly Pick<Group, "id">[], resumeId: string | undefined, home?: string): string {
  const known = (id: string) => bots.some((b) => b.id === id) || groups.some((g) => g.id === id);
  const resumed = resumeId && (bots.some((b) => b.id === resumeId && !b.hidden) || groups.some((g) => g.id === resumeId)) ? resumeId : "";
  return selectedId && known(selectedId) ? selectedId : resumed || homeSelection(bots, home);
}

export function navigatedSince(
  owner: Pick<Bot, "threadId" | "switchingTo"> | undefined,
  since: Readonly<Record<string, number>> | undefined,
  current: Readonly<Record<string, number>>,
): boolean {
  return owner !== undefined && (owner.switchingTo !== undefined
    || (current[owner.threadId] ?? 0) !== (since?.[owner.threadId] ?? 0));
}

/** A snapshot that moves a bot off the thread a chat's own window shows it on. The window keeps that thread: it is the
 * chat it was opened for, or one switched to inside it, and not whichever thread the server names the bot on. */
export const snapshotMovesChat = (previous: Pick<Bot, "threadId"> | undefined, incoming: Pick<Bot, "threadId">, ownWindow: boolean): boolean =>
  ownWindow && previous !== undefined && incoming.threadId !== previous.threadId;

/** Whether a snapshot leaves the page on `previous`'s thread: in a chat's own window when the snapshot moves the bot
 * (`snapshotMovesChat`), the transcript kept with it being the one from before the snapshot. Elsewhere only the person's
 * own navigation while a snapshot that keeps navigation loaded keeps it. */
export function staysOnThread(
  previous: Pick<Bot, "threadId" | "switchingTo"> | undefined,
  incoming: Pick<Bot, "threadId">,
  since: Readonly<Record<string, number>> | undefined,
  current: Readonly<Record<string, number>>,
  preserve: boolean,
  ownWindow: boolean,
): boolean {
  return previous !== undefined && (snapshotMovesChat(previous, incoming, ownWindow) || (preserve && navigatedSince(previous, since, current)));
}

function keepNewTasks<T extends { threadId: string }>(previous: T[] | undefined, incoming: T[] | undefined, taskIdsAtStart: ReadonlySet<string> | undefined): T[] | undefined {
  if (!taskIdsAtStart) return incoming;
  const received = new Set(incoming?.map(task => task.threadId));
  const created = previous?.filter(task => !taskIdsAtStart.has(task.threadId) && !received.has(task.threadId)) ?? [];
  return created.length ? [...(incoming ?? []), ...created] : incoming;
}

function viewingHandoff(previous: Bot, incoming: Bot): boolean {
  const task = previous.tasks?.find(candidate => candidate.threadId === previous.threadId);
  return Boolean(task?.openedBy?.botId) && (incoming.tasks ?? []).some(candidate => candidate.threadId === previous.threadId);
}

/** The snapshot is the server's copy of the hand-off from its first row on, so a send it confirmed or a row it no longer
 * has does not linger; only the rows loaded before that first row stay. Without an overlap the snapshot wins. */
function reconcileTranscript(previous: Message[], incoming: Message[]): { messages: Message[]; earlier: boolean } {
  const start = incoming[0] ? previous.findIndex(message => message.id === incoming[0]!.id) : -1;
  return start > 0 ? { messages: [...previous.slice(0, start), ...incoming], earlier: true } : { messages: incoming, earlier: false };
}

/** `refresh`: the thread is kept across a snapshot that named another, so the messages kept are the ones from before it
 * and are to be read again (`awaitingThreadSnapshot`). */
export function keepBotNavigation(previous: Bot | undefined, incoming: Bot, preserve: boolean, taskIdsAtStart?: ReadonlySet<string>, refresh = false): Bot {
  // A reconnect snapshot does not preserve navigation, and the server often still names the older thread.
  // A hand-off another bot opened stays on screen while that thread remains.
  const keepHandoff = previous !== undefined && !preserve && viewingHandoff(previous, incoming);
  if ((!preserve && !keepHandoff) || !previous) return incoming;
  const sameOpenHandoff = keepHandoff && incoming.threadId === previous.threadId;
  const reconciled = sameOpenHandoff ? reconcileTranscript(previous.messages, incoming.messages) : null;
  return {
    ...incoming,
    threadId: previous.threadId,
    tasks: keepNewTasks(previous.tasks, incoming.tasks, taskIdsAtStart),
    switchingTo: previous.switchingTo,
    awaitingThreadSnapshot: refresh || previous.awaitingThreadSnapshot,
    messages: reconciled ? reconciled.messages : previous.messages,
    hasMore: reconciled ? (reconciled.earlier ? previous.hasMore : incoming.hasMore) : previous.hasMore,
    activeLeafId: sameOpenHandoff ? (incoming.activeLeafId === undefined ? previous.activeLeafId : incoming.activeLeafId) : previous.activeLeafId,
    pinnedMessageId: previous.pinnedMessageId,
  };
}

/** The frames a snapshot leaves buffered: those of a conversation still awaited once it is in, whose transcript a read
 * still under way brings, so that what reached the page meanwhile is replayed on it. Every other buffer goes, the
 * snapshot holding what was buffered for those conversations. */
export function awaitedBuffers<T>(buffered: Readonly<Record<string, T>>, owners: readonly Pick<Bot, "threadId" | "awaitingThreadSnapshot">[]): Record<string, T> {
  return Object.fromEntries(Object.entries(buffered).filter(([threadId]) => owners.some((owner) => owner.awaitingThreadSnapshot && owner.threadId === threadId)));
}

export function keepGroupNavigation(previous: Group | undefined, incoming: Group, preserve: boolean, taskIdsAtStart?: ReadonlySet<string>): Group {
  if (!preserve || !previous) return incoming;
  return {
    ...incoming,
    threadId: previous.threadId,
    tasks: keepNewTasks(previous.tasks, incoming.tasks, taskIdsAtStart),
    messages: previous.messages,
    hasMore: previous.hasMore,
    pinnedCwd: previous.pinnedCwd,
    pinnedMessageId: previous.pinnedMessageId,
    usage: previous.usage,
    memberContext: previous.memberContext,
    busyBotId: previous.busyBotId,
    turnStartedAt: previous.turnStartedAt,
  };
}
