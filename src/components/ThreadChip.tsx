import type { HandoffStatusLine } from "../../shared/handoff-status";
import type { WireMessage, WireTask } from "../../shared/wire";
import { use } from "react";
import { ChevronRight, MessagesSquare } from "lucide-react";
import { openThread, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { activityText } from "@/lib/activity-text";
import { cn } from "@/lib/cn";
import { BotAvatar } from "./Avatar";
import { OpenExchangeContext } from "./HandoffExchange";
import { HandoffReply } from "./HandoffReply";
import { HandoffStatusChip } from "./HandoffStatusChip";

import { useInboxView } from "@/state/inbox";
import { answerKindOf, asMessage } from "./inbox/inbox-answer";
import { answerThread } from "./inbox/inbox-view";
import { QuestionCard } from "./QuestionCard";

function DelegatedQuestion({ target, asker, children }: { asker?: Message["from"]; target: NonNullable<WireMessage["threadRef"]>; children: React.ReactNode }) {
  const view = useInboxView();
  const matches = view?.rows.filter(row => row.card?.requestId === target.questionRequestId && row.tab === "needs-you");
  const row = matches?.find(item => item.origin?.botId === target.botId && item.origin.threadId === target.threadId && !item.origin.groupId);
  if (!row || (view?.threadId && matches?.length !== 1) || answerKindOf(row) !== "question") return children;
  const threadId = answerThread(view, row);
  if (!threadId) return children;
  return <QuestionCard key={row.id} threadId={threadId} message={asMessage(row)} asker={asker} />;
}

export type LiveThreadTaskStatus = Pick<WireTask, "busy" | "activity" | "waitingForTeammates" | "unread" | "handoff" | "updatedAt">;

const isTerminalHandoff = (line: HandoffStatusLine | undefined): boolean =>
  line?.state === "done" || line?.state === "failed";

/** Resolves the chip's live status: active server handoff wins; when a handoff has ended (and is no longer tracked)
 * or was opened without one (`start_thread(report_back: false)`), falls back to the target thread's live task state. */
export function resolveLiveThreadStatus(
  messageHandoff: HandoffStatusLine | undefined,
  task: LiveThreadTaskStatus | undefined,
  queued: boolean,
  fallbackId: string,
  fallbackAt: number,
): HandoffStatusLine | undefined {
  if (messageHandoff && !isTerminalHandoff(messageHandoff)) return messageHandoff;
  if (task?.handoff && !isTerminalHandoff(task.handoff)) return task.handoff;
  const id = messageHandoff?.id ?? fallbackId;
  const at = task?.updatedAt ?? messageHandoff?.at ?? fallbackAt;
  const forPerson = messageHandoff?.forPerson ? { forPerson: messageHandoff.forPerson } : {};
  if (task?.activity === "waiting-on-you") return { id, state: "waiting", waitingOn: { kind: "person" }, at, ...forPerson };
  if (task?.waitingForTeammates) return { id, state: "waiting", waitingOn: { kind: "bot" }, at, ...forPerson };
  if (task?.busy || task?.activity === "working" || task?.activity === "parked.computer" || queued) {
    return { id, state: "working", at, ...forPerson };
  }
  if (messageHandoff) return messageHandoff;
  if (task?.unread) return { id, state: "done", at };
  return undefined;
}

export function ThreadChip({ message, threadId }: { message: Message; threadId?: string }) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const openExchange = use(OpenExchangeContext);
  const ref: WireMessage["threadRef"] = message.threadRef;
  const tool = message.tool;
  const askedById = message.askedBy?.botId;
  const { bot, pictured, task, queued } = useStoreSelector((state) => {
    const target = ref ? state.bots.find((candidate) => candidate.id === ref.botId) : undefined;
    const targetTask = ref && target ? (target.tasks ?? []).find((candidate) => candidate.threadId === ref.threadId) : undefined;
    return {
      bot: target,
      pictured: askedById ? state.bots.find((candidate) => candidate.id === askedById) : target,
      task: targetTask,
      queued: Boolean(ref && state.pendingQueued?.[ref.threadId]?.length),
    };
  }, sameFields);
  if (!ref || !tool) return null;
  const direct = message.sentDirectly;
  const label = !direct ? activityText(tool, tool.name)
    : direct.room ? t("chat.sentDirectlyNotInRoom", { name: direct.name, room: direct.room }) : t("chat.sentDirectly", { name: direct.name });
  // A teammate's work for the bot that sent it is read in place of this chat; any other thread still opens in its own chat.
  const asker = message.from;
  // The helper's main chat is its talk with the person, not with the asker: that still opens there.
  const handoff = message.handoff, ended = isTerminalHandoff(handoff);
  const workThread = Boolean(bot && ref.threadId !== bot.threadId && task);
  const liveTask: LiveThreadTaskStatus | undefined = task
    ?? (bot && ref.threadId === bot.threadId
      ? { busy: bot.busy, activity: bot.activity, waitingForTeammates: bot.waitingForTeammates, unread: bot.unread }
      : undefined);
  const liveStatus = resolveLiveThreadStatus(handoff, liveTask, queued, ref.threadId, message.at);
  const exchange = openExchange && !direct && asker && bot && asker.botId !== bot.id && workThread
    ? { asker, helper: { botId: bot.id, name: bot.name, color: bot.color }, threadId: ref.threadId, ...(handoff ? { id: handoff.id, sentAt: message.at, ...(ended ? { endedAt: handoff.at } : {}) } : {}) }
    : null;
  const exchangeLabel = bot ? t("chat.handoffExchange.open", { name: bot.name }) : "";
  const chip = (
    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
    {exchange ? (
      <button
        type="button"
        data-thread-chip={ref.threadId}
        data-exchange-chip
        onClick={() => openExchange?.(exchange)}
        aria-label={exchangeLabel}
        title={exchangeLabel}
        className={cn("ui-pill", tool.ok === false && "text-danger")}
      >
        {bot && <BotAvatar bot={bot} state="happy" size={16} animated={false} />}
        <span dir="auto" className="max-w-[240px] truncate">{exchange.helper.name}</span>
      </button>
    ) : (
      <button
        type="button"
        data-thread-chip={ref.threadId}
        onClick={() => openThread(store.dispatch, ref, store.state(), showThreads)}
        title={t("chat.openThread", { title: ref.title })}
        className={cn("ui-pill", tool.ok === false && "text-danger")}
      >
        {pictured ? <BotAvatar bot={pictured} state="happy" size={16} animated={false} /> : <MessagesSquare size={13} aria-hidden="true" />}
        <span className="max-w-[480px] truncate">{label}</span>
        <ChevronRight size={13} />
      </button>
    )}
    {liveStatus && <HandoffStatusChip line={liveStatus} />}
    </span>
  );
  if (ref.questionRequestId) return <DelegatedQuestion target={ref} asker={message.from}>{chip}</DelegatedQuestion>;
  return (
    <HandoffReply message={message} threadId={threadId}>
      {message.checkChanges ? (
        <div className="flex min-w-0 max-w-full flex-col items-start gap-1">
          {chip}
          <details data-check-changes className="group/changes w-fit max-w-full rounded-xl border border-hairline/40 bg-panel text-[13px] open:w-[min(38rem,100%)]">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-1.5 text-ink-secondary hover:bg-raised touch:min-h-10">
              {t("activity.tool.team.whatChanged")}
              <ChevronRight size={13} className="ml-auto shrink-0 group-open/changes:rotate-90" aria-hidden="true" />
            </summary>
            <p dir="auto" className="max-h-80 overflow-auto border-t border-hairline/40 px-3 py-2 whitespace-pre-wrap break-words text-ink">{message.checkChanges}</p>
          </details>
        </div>
      ) : chip}
    </HandoffReply>
  );
}
