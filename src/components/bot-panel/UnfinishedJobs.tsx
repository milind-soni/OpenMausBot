import { isCancelledTranscriptRow } from "../../../shared/client-cancel";
import { failedTurnCause } from "../../../shared/failed-turn";
import { lastRequests } from "@/lib/automation-note";
import { useCanWriteIn } from "@/lib/cloud-guest";
import { startComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { useRunAgain } from "@/lib/run-again";
import { localizedTaskTitle } from "@/lib/task-title";
import type { LocaleKey } from "@/locales";
import type { Bot, Message, Task } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { canRedoFiles, RedoStep } from "../DigestChip";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { useMayAct } from "../SharedQueueLine";
import { canRenameBotThread } from "../thread-rename";
import { useThreadRenameMenu } from "../ThreadContextMenu";
import { ListHeading } from "./rows";

type Thread = Task & { queued?: boolean };

function status(task: Thread, lines: readonly Message[]): LocaleKey | null {
  if (task.activity === "waiting-on-you") return "task.waiting";
  if (task.activity === "no-signal") return "canvas.status.noSignal";
  if (task.activity === "dead") return "subagents.failed";
  if (task.busy || task.queued || task.waitingForTeammates || task.activity === "working" || task.activity === "parked.computer") return null;
  let turn: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.role === "user" || (turn && line.turnId !== turn)) break;
    if (isCancelledTranscriptRow(line)) return "chat.turnStopped";
    if (line.kind === "digest") {
      if (line.digest?.error) return "subagents.failed";
      if (!line.turnId) break;
      turn = line.turnId;
    }
    if (!turn && line.kind === "activity" && line.tool?.ok === false && !line.tool.partial && failedTurnCause(line.tool.name) !== null) return "subagents.failed";
    if (line.kind === "text" && !turn) break;
  }
  return null;
}

function JobActions({ bot, task, lines, select }: {
  bot: Bot; task: Thread; lines: Message[]; select: (task: Task) => void;
}) {
  const write = useCanWriteIn(task.threadId, bot.yourAccess);
  const mayAct = useMayAct();
  const dispatch = useStoreDispatch();
  const { answered } = lastRequests(lines);
  const { redo } = useRunAgain(lines, answered, { id: bot.id, threadId: task.threadId, busy: task.busy }, dispatch);
  if (!write || bot.yourAccess === "none" || task.busy || task.queued || task.waitingForTeammates) return null;
  const last = lines.findLast((line) => line.role === "user" || line.kind === "digest" || line.kind === "activity" || line.kind === "text");
  const digest = last?.kind === "digest" ? last.digest : undefined;
  const goOn = () => {
    startComposerDraft(`bot:${bot.id}:${task.threadId}`, t("botPanel.jobs.prompt"), []);
    select(task);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 px-3 text-[12px]">
      <button type="button" className="touch:min-h-10 text-accent hover:underline" onClick={goOn}>{t("chat.secret.continue")}</button>
      {redo && digest && digest.threadId === task.threadId && digest.botId === bot.id && digest.turnId === redo.turnId
        && answered?.text && !answered.automated && !answered.reaction && mayAct(answered.sender) && canRedoFiles(digest) &&
        <RedoStep key={redo.turnId} onRedo={redo.run} filesBack={digest.files.putBack === true} />}
    </div>
  );
}

export function UnfinishedJobs({ bot, tasks, recent, select }: {
  bot: Bot; tasks: Thread[]; recent: (threadId: string) => Message[] | undefined; select: (task: Task) => void;
}) {
  const dispatch = useStoreDispatch();
  const originals = new Map(bot.tasks?.map((task) => [task.threadId, task]));
  const jobs = bot.switchingTo ? [] : tasks.flatMap((row) => {
    const own = originals.get(row.threadId);
    if (own?.closedBy || own?.archivedAt !== undefined) return [];
    const task = own ? { ...own, queued: row.queued } : row;
    const lines = recent(task.threadId) ?? [];
    const state = status(task, lines);
    return state ? [{ task, lines, state }] : [];
  });
  const list = useThreadRenameMenu(jobs, {
    keyOf: ({ task }) => task.threadId,
    titleOf: ({ task }) => localizedTaskTitle(task.title),
    canRename: ({ task }) => canRenameBotThread(bot, task),
  });
  if (!jobs.length) return null;
  const title = t("botPanel.jobs.title");
  return (
    <section data-panel-card="jobs" aria-label={title}>
      <ListHeading>{title}</ListHeading>
      {jobs.map((job) => {
        const { task, lines, state } = job;
        return (
          <div key={task.threadId} className="pb-2">
            {list.renamingKey === task.threadId ? (
              <div className="flex min-h-10 items-center px-3">
                <ThreadRenameField title={task.title} className="w-full"
                  onDone={(next, refocus) => list.finishRename(job, next, refocus, (title) => dispatch({ type: "renameTask", botId: bot.id, threadId: task.threadId, title }))} />
              </div>
            ) : (
              <button {...list.rowProps(job)} type="button" data-job-thread={task.threadId} onClick={() => select(task)}
                className="flex min-h-10 w-full items-center gap-2 rounded-lg px-3 text-start text-[13px] text-ink hover:bg-menu-hover">
                <span className="min-w-0 flex-1 truncate" dir="auto">{localizedTaskTitle(task.title)}</span>
                <span className="text-[12px] text-ink-secondary">{t(state)}</span>
              </button>
            )}
            {(state === "chat.turnStopped" || state === "subagents.failed") &&
              <JobActions bot={bot} task={task} lines={lines} select={select} />}
          </div>
        );
      })}
      {list.menu}
    </section>
  );
}
