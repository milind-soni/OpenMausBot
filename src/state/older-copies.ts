// Many answers bring a whole bot, and one with thousands of conversations is seconds on its way over a slow connection.
// The live frames of what changes meanwhile are small and overtake it. Nobody sends them again, so the older copy must
// not undo them.
//
// Every copy of a bot says how far the live events were when it was read (`asOf`), the one held here too, and a frame says
// where it stands among them. What this page heard of the bot after a copy was read, from a frame or a whole list, takes the
// place of what the copy says before it is applied. A server from before `asOf` sends whole bots, and the next one repairs an
// older copy: then nothing here does anything.
import { isPlaceId } from "../../shared/place-ids";
import { wholeBotFrame } from "./bot-thread-frame";
import { openRunOf, withKnownRuns } from "./left-out-runs";
import { mergeTaskStamps } from "./thread-stamps";
import type { Action, AppState, Bot, BotAnnouncement, Task } from "./store";

type Reduce = (state: AppState, action: Action) => AppState;

/** What this page was last told of one bot, and when. */
interface Heard {
  /** All of it, but for finished runs; null when it is gone. */
  whole?: { at: number; bot: BotAnnouncement | null };
  /** Its own fields, when they were told of after the whole of it. */
  own?: { at: number; bot: BotAnnouncement };
  /** Each conversation as it was last told of by itself, the first told of first; null for a deleted one. */
  threads: Map<string, { at: number; task: Task | null }>;
  /** When it last came with a whole list. */
  listedAt: number;
}

const NOTHING = (): Heard => ({ threads: new Map(), listedAt: 0 });
/** Between the names that are older than the first list and those that are newer. */
const FIRST_STREAM = 1_000;

/** The reducer, with an older copy of a bot never undoing what this page heard later. `unsaved` puts what this page is
 * still saving on top of what the server said. */
export function keepNewer(reduce: Reduce, unsaved: (bot: BotAnnouncement) => BotAnnouncement): Reduce {
  const heard = new Map<string, Heard>();
  /** A server that starts again counts from 1 under a new name. The names met here, and how new each is. */
  const streams = new Map<string, number>();

  /** A cursor as a number that only grows, whichever name it was counted under. `frameOf`: the bot of a live frame. The
   * frames of this page's own server wait for its list, so a name that is met first in one of them is older than the list
   * that is here: the server started again while the page was opening. Those of another place do not wait. */
  const moment = (cursor: string, frameOf?: string): number => {
    const [stream = "", seq] = cursor.split(":"), met = [FIRST_STREAM, ...streams.values()];
    if (!streams.has(stream)) streams.set(stream, frameOf !== undefined && !isPlaceId(frameOf) ? Math.min(...met) - 1 : Math.max(...met) + 1);
    return streams.get(stream)! * 1e12 + Number(seq);
  };

  const heardGone = (at: number, botId: string): void => {
    heard.set(botId, { whole: { at, bot: null }, threads: new Map(), listedAt: at });
  };
  const heardWhole = (at: number, bot: BotAnnouncement, inList: boolean): void => {
    const { whole, threads, listedAt } = heard.get(bot.id) ?? NOTHING();
    // The frames that came in while a list was read are applied after it, and some are from before it.
    if (whole && whole.at > at) return;
    // It leaves finished runs out, so what was told of those still stands. A list is read again after a time when nothing
    // was heard: then only that one is gone does.
    if (inList) for (const [threadId, { task }] of threads) if (task) threads.delete(threadId);
    // Not its messages: they would be kept here long after the chat has let go of them.
    heard.set(bot.id, { whole: { at, bot: { ...bot, messages: undefined } }, threads, listedAt: inList ? at : listedAt });
  };
  const heardList = (at: number, bots: readonly Bot[]): void => {
    for (const bot of bots) if (bot.asOf) heardWhole(at, bot, true);
    const listed = new Set(bots.map((bot) => bot.id));
    for (const botId of heard.keys()) if (!listed.has(botId) && !isPlaceId(botId)) heardGone(at, botId);
  };
  const heardFrame = (at: number, bot: BotAnnouncement, tasksPartial: boolean): void => {
    if (!tasksPartial) return heardWhole(at, bot, false);
    const known = heard.get(bot.id) ?? NOTHING();
    // New ones stand first in a frame, the newest before the others.
    for (const task of (bot.tasks ?? []).toReversed()) known.threads.set(task.threadId, { at, task });
    heard.set(bot.id, { ...known, own: { at, bot: { ...bot, messages: undefined } } });
  };

  /** A copy read at `at`, with what was heard after that in place of what it says; null when the bot is gone. The
   * conversation it opens, and its messages, stay its own unless that one is gone. */
  const upToDate = (copy: BotAnnouncement, at: number, { whole, own, threads, listedAt }: Heard): BotAnnouncement | null => {
    if (whole && whole.at > at && !whole.bot) return null;
    const since = Math.max(at, whole?.at ?? 0), later = [...threads].filter(([, thread]) => thread.at > at);
    if (!copy.tasks || (since === at && !later.length && !(own && own.at > at))) return copy;
    const told = (from: number, to: number): Task[] => later.flatMap(([, { at, task }]) => task && at > from && at <= to ? task : []).toReversed();
    const deleted = new Set(later.flatMap(([threadId, { task }]) => task ? [] : threadId));
    // A list says nothing of the runs it leaves out, and those of an older copy may be gone.
    const { tasks = [] } = at < listedAt ? openRunOf(copy as Bot, true)! : copy;
    let bot: BotAnnouncement = { ...copy, tasks: tasks.filter((task) => !deleted.has(task.threadId)) };
    // Of what was told before the whole bot, the runs that it leaves out still stand, but that they have finished.
    if (whole?.bot && since > at) bot = withKnownRuns(wholeBotFrame(bot, { ...whole.bot, tasks: told(at, since) }), whole.bot);
    if (own && own.at > since) bot = wholeBotFrame(bot, { ...own.bot, tasks: told(since, Infinity) });
    const { threadId, messages, hasMore, activeLeafId } = copy, stays = bot.tasks?.some((task) => task.threadId === threadId);
    return {
      ...unsaved(bot),
      // How many runs this page does not hold is as it was.
      threadCounts: whole?.bot?.threadCounts,
      ...(stays ? { threadId, messages, hasMore, activeLeafId } : { awaitingThreadSnapshot: true }),
    };
  };

  return (state, action) => {
    switch (action.type) {
      case "hydrate":
        if (action.asOf) heardList(moment(action.asOf), action.bots);
        break;
      case "deleteBot":
        if (action.asOf) heardGone(moment(action.asOf, action.botId), action.botId);
        break;
      case "threadsDeleted":
        if (action.asOf) for (const threadId of action.threadIds) heard.get(action.botId)?.threads.set(threadId, { at: moment(action.asOf, action.botId), task: null });
        break;
      case "botPatched": case "taskSwitched": case "botAdded": {
        const known = heard.get(action.bot.id), { threadId } = action.bot;
        if (action.type === "botPatched" && action.frame) {
          const { asOf, bot } = action.frame, at = moment(asOf, bot.id);
          heardFrame(at, { ...bot, asOf }, action.tasksPartial === true);
          // How many runs a newer list left out still stands.
          const listed = !action.tasksPartial && known?.whole && known.whole.at > at ? known.whole.bot : null;
          return reduce(state, { ...action, bot: { ...action.bot, asOf, ...(listed ? { threadCounts: listed.threadCounts } : {}) } });
        }
        // Else a server that does not say, or one conversation that was just read by itself, on what this page holds of its
        // bot (left-out-runs.ts).
        if (!action.bot.asOf || (action.type === "botPatched" && action.tasksPartial)) break;
        const newest = known ? upToDate(action.bot, moment(action.bot.asOf), known) : action.bot;
        if (!newest) return state;
        const here = state.bots.find((bot) => bot.id === action.bot.id), { tasks, ...latest } = withKnownRuns(here, newest);
        // Every line moves its conversation's time on, here as at the server, and no bot frame says so.
        const bot = { ...latest, ...(tasks ? { tasks: mergeTaskStamps(here?.tasks, tasks) } : {}) } as Bot;
        if (action.type !== "taskSwitched" || newest === action.bot) return reduce(state, { ...action, bot });
        if (bot.threadId !== threadId) return reduce(reduce(state, { type: "botPatched", bot }), { type: "switchTaskFailed", botId: bot.id, threadId });
        // What this page holds of that conversation is newer than the answer, not only newer than the question.
        return reduce(state, { ...action, bot, taskAtStart: action.bot.tasks?.find((task) => task.threadId === threadId) });
      }
    }
    return reduce(state, action);
  };
}
