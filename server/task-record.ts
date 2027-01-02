import { approvalModeFor, type ApprovalMode } from "../shared/approval-mode.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import type { TaskOpenedBy } from "../shared/wire.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { mainThread } from "./main-thread.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

export const UNTITLED_THREAD = "New thread";
const TASK_TITLE_MAX = 80;

export function threadTitleFrom(title?: string): string {
  return title?.trim().slice(0, TASK_TITLE_MAX) || UNTITLED_THREAD;
}

/** A new thread's first keys, in the order bots.json and groups.json have always stored them. */
export function newTaskIdentity(title: string, creationKey?: string) {
  const createdAt = Date.now();
  return { threadId: newId(), title, createdAt, updatedAt: createdAt, ...(creationKey ? { creationKey } : {}) };
}

export function sameContextModel(from: ModelSelection, to: ModelSelection | undefined): boolean {
  return from.instanceId === to?.instanceId && from.model === to.model;
}

export function resetContextOnModelChange(task: TaskRecord, from: ModelSelection, to: ModelSelection): Partial<TaskRecord> {
  if (sameContextModel(from, to)) return {};
  return {
    lastContextModel: undefined,
    ...(task.usage?.context && { usage: { ...task.usage, context: undefined } }),
  };
}

export function taskCountsAsBotUnread(task: Pick<TaskRecord, "unread" | "routineRunId" | "archivedAt">): boolean {
  return Boolean(task.unread) && !task.routineRunId && task.archivedAt === undefined;
}

export function reopenForAsk(bot: BotRecord, task: TaskRecord, at: number): void {
  delete task.archivedAt;
  delete task.archiveReadId;
  delete task.closedBy;
  task.askedAt = at;
  bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
}

export function clearSurfaces(tasks: readonly TaskRecord[]): void {
  for (const task of tasks) {
    task.surface = undefined;
    task.surfaceSource = undefined;
  }
}

export function titleFromFirstMessage(task: TaskRecord, title: string): void {
  task.title = title;
  Object.assign(task, { titleFromFirstMessage: true, titleMode: "automatic" });
}

export type ReadCursor = Pick<TaskRecord, "lastReadMessageId">;

/** Reading a conversation also ends the mark a person made to keep it unread. */
export function readUpTo(bot: BotRecord, tasks: readonly TaskRecord[], cursors: ReadonlyMap<string, ReadCursor>): void {
  for (const task of tasks) {
    Object.assign(task, cursors.get(task.threadId));
    task.unread = false;
    delete task.heldUnread;
  }
  bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
}

export function unreadTargetTask(bot: BotRecord, active: TaskRecord | undefined, unread: boolean | undefined): TaskRecord | undefined {
  if (unread !== true) return active && !active.routineRunId ? active : undefined;
  if (active && !active.routineRunId && active.archivedAt === undefined) return active;
  // The main thread as saved for the bot: the one kept for it under its current choice, else that choice.
  const kept = bot.mainThreadKept?.id && bot.mainThreadKept.under === bot.mainThreadChoice ? bot.mainThreadKept.id : bot.mainThreadChoice;
  const fallbackId = mainThread(bot.tasks ?? [], kept);
  return bot.tasks?.find((task) => task.threadId === fallbackId && !task.routineRunId && task.archivedAt === undefined);
}

/** A new thread starts at its bot's level. A pending grant is not that level: a composer grant belongs to its own
 * thread, and a bot-wide one may still roll back, so a thread made meanwhile follows the bot live instead of keeping
 * the Ask mask the grant shows (or a Full access that was never confirmed). */
function botLevel(bot: BotRecord): Pick<TaskRecord, "approvalMode" | "autoApprove" | "alwaysAllow"> {
  if (bot.approvalGrant && !bot.approvalGrant.threadOnly) return {};
  return { approvalMode: approvalModeFor({ ...bot, approvalGrant: undefined }), autoApprove: Boolean(bot.autoApprove), alwaysAllow: [...(bot.alwaysAllow ?? [])] };
}

/** The level a new thread opens at, when not its bot's: exactly "ask" or "full" with no saved grants (a Bot API thread, an
 * engine its bot's level does not carry to, a level picked for it), or `from` the conversation that opened it, with the bot's
 * own saved grants (spawn-level.ts). */
export type NewThreadLevel = "ask" | "full" | { from: ApprovalMode };

const levelFrom = (bot: BotRecord, mode: ApprovalMode) => ({ approvalMode: mode, autoApprove: mode === "auto", alwaysAllow: [...(bot.alwaysAllow ?? [])] });

export function buildTask(bot: BotRecord, title?: string, projectId?: string, openedBy?: TaskOpenedBy,
  approvalMode?: NewThreadLevel, modelSelection?: ModelSelection, cwd?: string | null, creationKey?: string, replacementApplied = false): TaskRecord {
  return {
    ...newTaskIdentity(threadTitleFrom(title), creationKey),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(projectId ? { projectId } : {}),
    ...(openedBy ? { openedBy: structuredClone(openedBy) } : {}),
    ...(replacementApplied && modelSelection ? { replacementApplied: structuredClone(modelSelection) } : {}),
    resumeCursors: {},
    ...(modelSelection && (openedBy?.pickedModel !== undefined || !sameModelSelection(modelSelection, bot.modelSelection)) ? { modelSelection: structuredClone(modelSelection) } : {}),
    ...(typeof approvalMode === "string" ? { approvalMode, autoApprove: false, alwaysAllow: [] } : approvalMode ? levelFrom(bot, approvalMode.from) : botLevel(bot)),
    unread: false,
    activity: "idle",
    busy: false,
  };
}
