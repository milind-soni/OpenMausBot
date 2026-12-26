import type { WireMessage } from "../../shared/wire";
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

export function ThreadChip({ message, threadId }: { message: Message; threadId?: string }) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const openExchange = use(OpenExchangeContext);
  const ref: WireMessage["threadRef"] = message.threadRef;
  const tool = message.tool;
  const askedById = message.askedBy?.botId;
  const { bot, pictured } = useStoreSelector((state) => {
    const target = ref ? state.bots.find((candidate) => candidate.id === ref.botId) : undefined;
    return { bot: target, pictured: askedById ? state.bots.find((candidate) => candidate.id === askedById) : target };
  }, sameFields);
  if (!ref || !tool) return null;
  const direct = message.sentDirectly;
  const label = !direct ? activityText(tool, tool.name)
    : direct.room ? t("chat.sentDirectlyNotInRoom", { name: direct.name, room: direct.room }) : t("chat.sentDirectly", { name: direct.name });
  // A teammate's work for the bot that sent it is read in place of this chat; any other thread still opens in its own chat.
  const asker = message.from;
  // The helper's main chat is its talk with the person, not with the asker: that still opens there.
  const handoff = message.handoff, ended = handoff?.state === "done" || handoff?.state === "failed";
  const workThread = bot && ref.threadId !== bot.threadId && (bot.tasks ?? []).some((task) => task.threadId === ref.threadId);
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
    {message.handoff && <HandoffStatusChip line={message.handoff} />}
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
