// An automation's finished runs are left out of the first list and of whole bot frames (`?runs=active`): almost every
// list here skips them, and one bot can have thousands. So a run missing from a list says nothing about whether it
// still exists. It is gone only on a "thread.deleted" frame or when the server, asked for it by id, does not have it
// (docs/design/threads-in-sqlite.md, section 13).
//
// Only a server that left something out says so (`threadCounts` on the bot). An older one ignores the question and
// sends every conversation, and then nothing here does anything.
import { api, ApiError } from "./api";
import { MESSAGE_PAGE_SIZE } from "./first-snapshot";
import { everyRunHeld, leavesRunsOut, listArrived } from "./held-runs";
import type { Action, AppState, Bot, BotAnnouncement, Task } from "./store";

type Dispatch = (action: Action) => void;
type Listed = Pick<Bot, "tasks" | "threadCounts">;
/** A conversation as something names it: without `botId`, whichever bot has it. */
export interface NamedThread { botId?: string; threadId: string }

/** A run the list no longer carries has finished: the server sends every run that is working, waiting, pinned or unread. */
function finished(run: Task): Task {
  const { activity, turnStartedAt: _turnStartedAt, pinned: _pinned, askedBy: _askedBy, waitingForTeammates: _waiting, ...rest } = run;
  const over = activity === undefined || activity === "idle" || activity === "dead";
  if (over && !run.busy && !run.unread && !run.pinned && !run.waitingForTeammates) return run;
  return { ...rest, ...(over && activity ? { activity } : {}), busy: false, unread: false };
}

/** A bot as sent, with the runs known here that its list left out; the same object when there are none to add. */
export function withKnownRuns<T extends Listed>(known: Pick<Bot, "tasks"> | undefined, bot: T): T {
  if (!leavesRunsOut(bot) || !bot.tasks) return bot;
  const whole = withRuns(known, bot, bot.tasks);
  listArrived(whole);
  return whole;
}

function withRuns<T extends Listed>(known: Pick<Bot, "tasks"> | undefined, bot: T, tasks: Task[]): T {
  if (!known?.tasks) return bot;
  const sent = new Set(tasks.map((task) => task.threadId));
  const kept = known.tasks.filter((task) => task.routineRunId && !sent.has(task.threadId));
  return kept.length ? { ...bot, tasks: [...tasks, ...kept.map(finished)] } : bot;
}

/** What a list that is read again keeps of the runs known here: only the open one, when the chat stays on it. The others
 * may have changed or gone while nothing was heard, and are asked for again where something names them. */
export function openRunOf(known: Bot | undefined, stays: boolean): Pick<Bot, "tasks"> | undefined {
  return known && { tasks: known.tasks?.filter((task) => task.threadId === known.threadId && (stays || task.openedBy?.botId)) };
}

/** Conversations the server deleted. The bot's own frame follows and moves the chat off one that was open. */
export function withoutThreads(state: AppState, botId: string, threadIds: readonly string[]): AppState {
  const gone = new Set(threadIds);
  return { ...state, bots: state.bots.map((bot) => bot.id === botId && bot.tasks?.some((task) => gone.has(task.threadId))
    ? { ...bot, tasks: bot.tasks.filter((task) => !gone.has(task.threadId)) } : bot) };
}

/** Conversations fetched by id. One learned meanwhile from a frame is newer and stays. */
export function withLoadedThreads(state: AppState, botId: string, threads: readonly Task[]): AppState {
  return { ...state, bots: state.bots.map((bot) => {
    const added = bot.id === botId ? threads.filter((thread) => !holds(bot, thread.threadId)) : [];
    return added.length ? { ...bot, tasks: [...(bot.tasks ?? []), ...added] } : bot;
  }) };
}

type Holder = { threadId: string; tasks?: ReadonlyArray<{ threadId: string }> };
// Every run a transcript names asks on each store change; an unchanged list keeps its array.
const idsOf = new WeakMap<object, ReadonlySet<string>>();

function holds({ threadId: shown, tasks }: Holder, threadId: string): boolean {
  if (!tasks) return shown === threadId;
  let ids = idsOf.get(tasks);
  if (!ids) idsOf.set(tasks, ids = new Set(tasks.map((task) => task.threadId)));
  return ids.has(threadId);
}

/** A conversation of the bot that something names and that is not held here, unless the server said it is gone. */
export const mayBeLeftOut = (bot: Holder & Pick<Bot, "id" | "threadCounts">, threadId: string): boolean =>
  leavesRunsOut(bot) && !holds(bot, threadId) && asked.get(`${bot.id}/${threadId}`) !== "none";

/** The bots to ask for a conversation nothing here holds; none when it is held, or no bot it could be of left any out. */
export function botsToAsk(state: Pick<AppState, "bots" | "groups">, { botId, threadId }: NamedThread): string[] {
  const asked = state.bots.filter((bot) => leavesRunsOut(bot) && (botId === undefined || bot.id === botId));
  if (!asked.length || state.bots.some((bot) => holds(bot, threadId)) || state.groups.some((group) => holds(group, threadId))) return [];
  return asked.map((bot) => bot.id);
}

const AT_ONCE = 4;
const waiting: Array<() => void> = [];
let running = 0;

/** A transcript can name many runs: a few requests at a time. */
async function inTurn<T>(request: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((resolve) => { waiting.push(resolve); });
  else running += 1;
  try { return await request(); } finally {
    const next = waiting.shift();
    if (next) next(); else running -= 1;
  }
}

/** One entry per conversation asked for: the request in flight, or that the server does not have it. */
const asked = new Map<string, Promise<void> | "none">();

/** Learns one conversation by id. Resolves once it is known, or known not to be there; never rejects. */
export function loadThread(dispatch: Dispatch, botId: string, threadId: string): Promise<void> {
  const key = `${botId}/${threadId}`, before = asked.get(key);
  if (before) return before === "none" ? Promise.resolve() : before;
  const request = inTurn(() => api<{ thread: Task }>(`/api/bots/${encodeURIComponent(botId)}/threads/${encodeURIComponent(threadId)}`)).then(({ thread }) => {
    // A "thread.deleted" that arrived meanwhile has the last word.
    if (asked.get(key) !== "none") { asked.delete(key); dispatch({ type: "threadsLoaded", botId, threads: [thread] }); }
  }, (error: unknown) => {
    if (error instanceof ApiError && (error.status === 404 || error.status === 410)) asked.set(key, "none"); else asked.delete(key);
  });
  asked.set(key, request);
  return request;
}

/** The server said these are gone: they are not asked for again. */
export function noteDeleted(botId: string, threadIds: readonly string[]): void {
  for (const threadId of threadIds) asked.set(`${botId}/${threadId}`, "none");
}

/** The open runs being asked for again. `sent`: a frame carried it meanwhile, which is newer than the answer. */
const rechecks = new Map<string, { sent: boolean; again: boolean }>();

/** Call with the bots of a list or a frame, once it is applied. A finished run that is open here is kept though the
 * list leaves it out, and the bot may have changed for all its conversations, or this one may have gone: it is asked
 * for again, and one that is gone is left for the chat the server has open. */
export function recheckOpenRuns(dispatch: Dispatch, state: () => AppState, sent: readonly BotAnnouncement[]): void {
  for (const bot of sent) {
    const listed = new Set(bot.tasks?.map((task) => task.threadId));
    for (const [key, check] of rechecks) if (key.startsWith(`${bot.id}/`) && listed.has(key.slice(bot.id.length + 1))) check.sent = true;
    const known = state().bots.find((candidate) => candidate.id === bot.id);
    if (!bot.tasks || !leavesRunsOut(bot) || !known || listed.has(known.threadId) || !holdsOpenRun(known)) continue;
    const key = `${bot.id}/${known.threadId}`, open = rechecks.get(key);
    if (asked.get(key) === "none") continue;
    if (open) open.again = true; else void recheck(dispatch, state, bot.id, known.threadId);
  }
}

const holdsOpenRun = (bot: Bot): boolean => bot.tasks?.some((task) => task.threadId === bot.threadId && task.routineRunId) === true;

async function recheck(dispatch: Dispatch, state: () => AppState, botId: string, threadId: string): Promise<void> {
  const key = `${botId}/${threadId}`, path = `/api/bots/${encodeURIComponent(botId)}`, check = { sent: false, again: false };
  const known = () => state().bots.find((bot) => bot.id === botId);
  rechecks.set(key, check);
  try {
    const { thread } = await inTurn(() => api<{ thread: Task }>(`${path}/threads/${encodeURIComponent(threadId)}`));
    const bot = known();
    if (!bot || !holds(bot, threadId) || check.sent) return;
    // Without the messages, as a frame of one changed thread comes: with them it would stand for a transcript that is awaited.
    const { messages: _held, ...announced } = bot;
    dispatch({ type: "botPatched", bot: { ...announced, tasks: [thread] }, tasksPartial: true });
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 410)) return;
    if (!known() || check.sent) return;
    noteDeleted(botId, [threadId]);
    dispatch({ type: "threadsDeleted", botId, threadIds: [threadId] });
    if (known()?.threadId !== threadId) return;
    await api<{ bot: BotAnnouncement }>(`${path}?messages=0`).then(async ({ bot }) => {
      const now = known();
      if (now?.threadId !== threadId) return;
      const opened = (bot.tasks ?? []).filter((task) => task.threadId === bot.threadId && !now.tasks?.some((held) => held.threadId === task.threadId));
      dispatch({ type: "botPatched", bot: { ...now, messages: undefined, threadId: bot.threadId, tasks: [...(now.tasks ?? []), ...opened] } as BotAnnouncement });
      // The chat it moved to waits for its messages, which nothing else asks for here.
      const waits = () => { const shown = known(); return shown?.threadId === bot.threadId && shown.awaitingThreadSnapshot ? shown : undefined; };
      if (!waits()) return;
      const page = await api<Pick<Bot, "messages" | "hasMore" | "activeLeafId">>(`/api/threads/${encodeURIComponent(bot.threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}`);
      const shown = waits();
      if (shown) dispatch({ type: "botPatched", bot: { ...shown, ...page, pinnedMessageId: bot.pinnedMessageId } });
    }).catch(() => {});
  } finally {
    rechecks.delete(key);
    if (check.again && known()?.threadId === threadId && asked.get(key) !== "none") void recheck(dispatch, state, botId, threadId);
  }
}

/** Runs `then` once this conversation is held, or known not to be there: at once when there is nothing to ask. For a
 * click whose answer depends on whether the conversation still exists; read the state again inside `then`. */
export function onceLoaded(dispatch: Dispatch, state: Pick<AppState, "bots" | "groups">, thread: NamedThread | undefined, then: () => void): void {
  const bots = thread ? botsToAsk(state, thread) : [];
  if (!thread || !bots.length) return then();
  void Promise.all(bots.map((botId) => loadThread(dispatch, botId, thread.threadId))).then(then);
}

/** Every conversation of a bot, for an action on all of them: the bot read whole, as it always could be. */
export async function loadEveryThread(dispatch: Dispatch, bot: Pick<Bot, "id" | "threadCounts"> | undefined): Promise<void> {
  if (!bot || !leavesRunsOut(bot)) return;
  const { bot: whole } = await api<{ bot: Bot }>(`/api/bots/${encodeURIComponent(bot.id)}?messages=0`);
  everyRunHeld(bot.threadCounts!);
  dispatch({ type: "threadsLoaded", botId: bot.id, threads: (whole.tasks ?? []).filter((task) => asked.get(`${bot.id}/${task.threadId}`) !== "none") });
}
