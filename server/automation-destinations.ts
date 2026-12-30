// Where an automation's runs report: the chat a routine chose, else the bot's main chat; every outside event, into a
// chat of its own. On a Cloud home a chat the owner writes in never gets words they did not choose, so a Mac they lend
// stays theirs there: a routine someone else wrote reports into a chat of its own too.
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { threadTitleFrom, type Message, type Store, type TaskRecord } from "./store.ts";

export interface AutomationDestinationDeps {
  store: Pick<Store, "bot" | "createTask" | "messagesFor" | "taskByThread">;
  mainThread(botId: string): string | undefined;
  runs(): readonly Pick<RoutineRun, "webhookId" | "routineId" | "botId" | "resultsThreadId" | "report">[];
  /** Only on a Cloud home. */
  cloud: {
    /** Null on a team, where the chats of an outside event are everyone's. */
    owner: string | null;
    personal?: boolean;
    /** Who a routine's chat counts as opened by. */
    opener(routineId: string, routine?: Routine): string;
    reportFromOthers(line: Message): boolean;
    /** Called for each chat made here, before anyone sees it; null: nobody's in particular. */
    opened(threadId: string, person: string | null): void;
    /** Whether nobody can read this chat any more (host/conversation-owners.ts). */
    closedToAll?(threadId: string): boolean;
  } | null;
}

function lastPostedThread(runs: ReturnType<AutomationDestinationDeps["runs"]>, routineId: string, botId: string): string | undefined {
  const report = runs.find((run) => run.routineId === routineId && run.botId === botId && run.report?.state === "posted")?.report;
  return report?.state === "posted" ? report.threadId : undefined;
}

function legacyResultsThread(routineName: string, task: Pick<TaskRecord, "title">): boolean {
  return task.title.endsWith(" · Results") || task.title === threadTitleFrom(`${routineName} · Results`);
}

/** The chat a routine opened for its own results, which no person has written in. */
export function isOwnResultsChat(routineName: string, task: Pick<TaskRecord, "title" | "askedAt">): boolean {
  return legacyResultsThread(routineName, task) && task.askedAt === undefined;
}

export function createAutomationDestinations(deps: AutomationDestinationDeps) {
  const { store, cloud } = deps;
  const available = (task: TaskRecord | null | undefined): task is TaskRecord =>
    Boolean(task && !task.routineRunId && !task.archivedAt && !task.closedBy && !cloud?.closedToAll?.(task.threadId));
  const newChat = (botId: string, title: string, person: string | null) =>
    store.createTask(botId, title, false, undefined, undefined, undefined, undefined, undefined, (created) => cloud?.opened(created.threadId, person))?.threadId;
  const chatOfItsOwn = (botId: string, name: string, person: string | null) => newChat(botId, `${name} · Results`, person);
  function isAvailable(botId: string, threadId: string): boolean {
    const bot = store.bot(botId);
    return Boolean(bot && !bot.hidden && available(store.taskByThread(botId, threadId)));
  }
  return {
    isAvailable,
    postThread(trigger: { botId: string; resultsThreadId?: string }, forceNew: boolean): string | undefined {
      const previous = trigger.resultsThreadId ? store.taskByThread(trigger.botId, trigger.resultsThreadId) : undefined;
      return !forceNew && available(previous) ? previous.threadId : newChat(trigger.botId, "Updates", null);
    },
    canChooseEventThread(botId: string, threadId: string): boolean {
      return !cloud && isAvailable(botId, threadId);
    },
    routine(routine: Routine, forceNew: boolean): { threadId: string; main?: true; previous?: true } | undefined {
      const bot = store.bot(routine.botId);
      const opener = cloud?.opener(routine.id, routine);
      // A routine outside work wrote reports nowhere a person already works, whatever chat it names.
      const chosen = !forceNew && opener !== CLOUD_OUTSIDE_KEY && routine.resultsThreadId && bot && !bot.hidden ? store.taskByThread(bot.id, routine.resultsThreadId) : undefined;
      const main = bot && !bot.hidden ? deps.mainThread(bot.id) : undefined;
      const mainAllowed = main && (!cloud || opener === cloud.owner);
      const personal = !cloud || (cloud.personal && opener === cloud.owner);
      if (available(chosen) && (personal || !(mainAllowed && legacyResultsThread(routine.name, chosen)))) return { threadId: chosen.threadId };
      if (personal && !forceNew && !routine.resultsThreadId && bot && !bot.hidden) {
        const id = routine.lastReportedThreadId ?? lastPostedThread(deps.runs(), routine.id, bot.id);
        const task = id ? store.taskByThread(bot.id, id) : undefined;
        // A main thread someone set takes the reports, for as long as the bot's main thread is still that one.
        const pinned = bot.mainThreadChoice && main === bot.mainThreadChoice ? main : undefined;
        if (available(task) && !(pinned && pinned !== task.threadId)) return { threadId: task.threadId, previous: true };
      }
      if (mainAllowed) return { threadId: main, main: true };
      const threadId = cloud ? chatOfItsOwn(routine.botId, routine.name, opener!) : undefined;
      return threadId ? { threadId } : undefined;
    },
    event({ webhookId, webhookName, botId }: { webhookId: string; webhookName: string; botId: string; eventSource?: "app" | "wait"; waitSetBy?: "owner" | "person" }): string | undefined {
      const bot = store.bot(botId);
      if (!bot || bot.hidden) return undefined;
      const history = deps.runs().filter((run) => run.webhookId === webhookId && run.botId === botId);
      const earlier = (!cloud ? lastPostedThread(history, webhookId, botId) : undefined) ?? history.find((run) => run.resultsThreadId)?.resultsThreadId;
      const kept = earlier ? store.taskByThread(botId, earlier) : undefined;
      const lines = available(kept) ? store.messagesFor(kept.threadId) : undefined;
      const stillItsOwn = kept && lines && (cloud ? lines.length === 0 || lines.some(cloud.reportFromOthers) : legacyResultsThread(webhookName, kept) || lines.some((line) => line.automation?.routineId === webhookId));
      return stillItsOwn ? kept.threadId : chatOfItsOwn(botId, webhookName, cloud?.owner ?? null);
    },
  };
}
