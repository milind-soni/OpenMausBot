import { groupDisplayName } from "@/lib/group-name";
// The conversations that are finished and already read, under the Inbox's active list, so a thread the person
// just read stays findable for a while instead of vanishing. Nothing here is stored: a thread qualifies while it is
// idle, has nothing unread and is not archived, and the ten most recent ones are shown.
import { CheckCircle2 } from "lucide-react";
import type { Bot, Group, Task } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import type { WorkStatus } from "@/lib/room-work";
import { AttentionFace, attentionOwnerName, isOpenThread, openThreadRow, threadRowDetail, type AttentionThread, type BotFace, type OpenThread } from "../SidebarBotActivity";
import { localizedTaskTitle } from "@/lib/task-title";
import { formatUpdatedAt, threadRecency, threadUpdatedLabel } from "../SidebarThreadRow";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { attentionThreadKey, useAttentionThreadRename } from "../thread-rename";
import { useThreadRenameMenu } from "../ThreadContextMenu";

export const FINISHED_LIMIT = 10;

/** A finished conversation, a bot's or a room's, opened the way the Inbox's active list opens it. */
export type FinishedThread = AttentionThread;

/** A thread that never moved is an empty "New thread" unless it was opened from a message or was read. */
function everStarted(task: { createdAt?: number; updatedAt?: number; origin?: unknown; lastReadMessageId?: string }): boolean {
  return (task.updatedAt ?? 0) > (task.createdAt ?? 0) || task.origin !== undefined || task.lastReadMessageId !== undefined;
}

/** Finished, already-read conversations, newest first: idle, nothing unread, not archived, bot threads and rooms. */
export function finishedThreads(bots: readonly Bot[], groups: readonly Group[] = [], queued: Record<string, unknown[]> = {},
  limit = FINISHED_LIMIT, readThreads?: ReadonlySet<string>, exclude?: ReadonlySet<string>): FinishedThread[] {
  const found: Array<FinishedThread & { at: number }> = [];
  for (const bot of bots) {
    if (bot.hidden) continue;
    for (const task of bot.tasks ?? []) {
      if (exclude?.has(task.threadId)) continue;
      if ((task.unread && !readThreads?.has(task.threadId)) || task.busy || task.routineRunId || task.archivedAt) continue;
      if (!everStarted(task)) continue;
      if (task.activity === "working" || task.activity === "waiting-on-you" || task.waitingForTeammates === true) continue;
      if (queued[task.threadId]?.length) continue;
      found.push({ kind: "bot", botId: bot.id, botName: bot.name, task: { ...task, queued: false }, at: threadRecency(task) });
    }
  }
  for (const group of groups) {
    if (group.dm) continue;
    for (const task of group.tasks ?? []) {
      if (exclude?.has(task.threadId)) continue;
      const mainThread = task.threadId === group.threadId;
      const unread = task.unread ?? (mainThread && group.unread);
      if ((unread && !readThreads?.has(task.threadId)) || task.archivedAt) continue;
      if (roomThreadWorking(group, task.threadId)) continue;
      // A bot opens a room's thread together with its first line, at times within one millisecond, so anything said in it counts
      // too. A bot's own chat, above, keeps the plain rule: its greeting always carries the time the chat was made.
      const started = task.lastThreadOrderAt !== undefined
        || everStarted({ ...task, lastReadMessageId: task.lastReadMessageId ?? (mainThread ? group.lastReadMessageId : undefined) });
      if (!started) continue;
      const speaker = roomThreadSpeakerId(group, task.threadId);
      const waiting = Boolean(speaker) && bots.find((bot) => bot.id === speaker)?.activity === "waiting-on-you";
      if (waiting || task.activity === "waiting-on-you") continue;
      if (queued[task.threadId]?.length) continue;
      found.push({ kind: "group", groupId: group.id, groupName: groupDisplayName(group), groupThreadId: group.threadId,
        task: { ...task, queued: false } as Task & { queued: boolean }, at: threadRecency(task) });
    }
  }
  return found.sort((a, b) => b.at - a.at).slice(0, limit).map(({ at: _at, ...row }) => row);
}

/** A read row's status: Closed for a closed room thread, else where its piece of work stands, else Read. */
export function readRowStatus(row: FinishedThread, work?: WorkStatus | null): string {
  if (row.kind === "group" && row.task.closedAt !== undefined) return t("inbox.settled.closed");
  return work?.label ?? t("inbox.settled.read");
}

export function FinishedThreads({ rows, faces, now, current, onOpen, work, className = "mx-1.5 mb-2" }: {
  /** Each work thread's status, by thread (use-room-work.ts). */
  work?: ReadonlyMap<string, WorkStatus>;
  /** From finishedThreads: the read conversations, without the ones the pinned section at the top already shows. */
  rows: readonly FinishedThread[];
  /** The bots' pictures, from botFaces: each row leads with its own. */
  faces: readonly BotFace[];
  /** The clock the row's last-activity label is relative to. */
  now: number;
  /** The conversation the chat window has open, marked like a selected sidebar row. */
  current?: OpenThread;
  onOpen(row: FinishedThread): void;
  className?: string;
}) {
  const rename = useAttentionThreadRename();
  const list = useThreadRenameMenu(rows, {
    keyOf: attentionThreadKey,
    titleOf: (row) => localizedTaskTitle(row.task.title),
    canRename: (row) => Boolean(rename?.canRename(row)),
  });
  if (!rows.length) return null;
  return (
    <section data-inbox-finished aria-label={t("inbox.settled.readTitle")} className={cn(className, "rounded-2xl bg-success/[0.07] p-1")}>
      {rows.map((row) => {
        const key = attentionThreadKey(row);
        const name = attentionOwnerName(row);
        const at = threadRecency(row.task);
        const title = localizedTaskTitle(row.task.title);
        const status = readRowStatus(row, work?.get(row.task.threadId));
        const label = t("attention.item", { title, name, status });
        const open = isOpenThread(row, current);
        if (list.renamingKey === key && rename) {
          return (
            <div key={key} className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-ink", open && openThreadRow)}>
              <AttentionFace entry={row} faces={faces} Icon={CheckCircle2} iconClass="text-ink-tertiary" />
              <ThreadRenameField title={row.task.title} className="flex-1"
                onDone={(next, refocus) => list.finishRename(row, next, refocus, (title) => rename.onRename(row, title))} />
            </div>
          );
        }
        return (
          <button key={key} {...list.rowProps(row)} type="button" aria-label={label} title={label}
            aria-current={open ? "page" : undefined} data-open-thread={open || undefined} onClick={() => onOpen(row)}
            className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-ink hover:bg-menu-hover", open && openThreadRow)}>
            <AttentionFace entry={row} faces={faces} Icon={CheckCircle2} iconClass="text-ink-tertiary" />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{title}</span>
              <span className="block truncate text-[12px] leading-4 text-ink-secondary">
                {threadRowDetail(name, row.task, status)} · <time data-finished-when dateTime={new Date(at).toISOString()} title={formatUpdatedAt(at)}>{threadUpdatedLabel(at, now)}</time>
              </span>
            </span>
          </button>
        );
      })}
      {list.menu}
    </section>
  );
}
