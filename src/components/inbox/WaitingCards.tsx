import { useState, type ComponentProps, type ReactNode } from "react";

import type { BoardItem } from "../../../shared/board";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import { cn } from "@/lib/cn";
import { openEngineSettings } from "@/lib/engine-focus";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { botLineText } from "@/lib/transcript-derivations";
import { openInboxWork } from "@/state/inbox";
import { openThread, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "../Avatar";
import { AskError, ASK_DARK_PRIMARY, ASK_QUIET_ANSWER, ASK_SECONDARY_BUTTON } from "../AskCard";
import { ELEVATED_CARD } from "../elevated";
import { QuestionCard } from "../QuestionCard";
import { TeamDownload } from "../TeamDeliverable";
import { useWorkChange } from "../team/work-actions";
import { asMessage, answerKindOf } from "./inbox-answer";
import { InboxAnswer } from "./InboxAnswer";
import { answerThread, textOf } from "./inbox-view";
import { useInboxActions, useInboxAsker } from "./use-inbox-actions";
import { fixLine, workAsk, type Waiting } from "./waiting";
import { useWaitingNames } from "./use-waiting";

/** How many waiting things a chat shows before "2 more". */
const SHOWN = 3;

function useOpenAt() {
  const store = useStoreRef(), showThreads = useShowThreads();
  return (botId: string, threadId: string, messageId?: string) => {
    openThread(store.dispatch, { botId, threadId }, store.state(), showThreads);
    if (messageId) store.dispatch({ type: "focusMessage", threadId, messageId });
  };
}

function AskThing({ row, view }: { row: InboxRow; view: InboxView }) {
  const asker = useInboxAsker(row), kind = answerKindOf(row), threadId = answerThread(view, row);
  if (kind !== "question" || !threadId) return <InboxAnswer kind={kind} view={view} row={row} asker={asker} />;
  const { kind: from, from: sender, origin } = row;
  return <QuestionCard threadId={threadId} asker={asker} message={{ ...asMessage(row), inbox: { kind: from, from: sender, ...(origin ? { origin } : {}) } }} />;
}

interface Place { label: string; hint: string; open(): void }

function PlaceLink({ place }: { place: Place }) {
  return <button type="button" onClick={place.open} aria-label={place.hint} title={place.hint}
    className="-ms-1 min-w-0 shrink truncate rounded-md px-1 text-ink-tertiary outline-none hover:bg-ink/[0.06] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus">· {place.label}</button>;
}

/** Anything but an ask: who it is from, what it is, and its one answer at the end of the line. */
function Thing({ asker, line, place, title, subtitle, action, children }: {
  asker?: Bot;
  line?: string;
  place?: Place;
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} data-ask-card="pending" data-look="ask-card" className={cn("w-full rounded-[18px] px-4 py-3 text-start", ELEVATED_CARD)}>
      <div className="flex min-w-0 items-center gap-4">
        <div className="min-w-0 flex-1">
          {line && <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary">
            {asker && <span aria-hidden="true" className="flex shrink-0"><BotAvatar bot={asker} state="happy" size={16} animated={false} motion="none" motionKey={0} label="" /></span>}
            <span dir="auto" className="min-w-0 truncate">{line}</span>
            {place && <PlaceLink place={place} />}
          </div>}
          <div dir="auto" className="text-[15px] font-medium leading-[22px] text-ink [overflow-wrap:anywhere]">{title}</div>
          {subtitle && <div dir="auto" className="mt-0.5 text-[14px] leading-5 text-ink-secondary [overflow-wrap:anywhere]">{subtitle}</div>}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

const Act = ({ only, ...button }: { only: boolean } & ComponentProps<"button">) => <button type="button" data-waiting-act="" className={only ? ASK_DARK_PRIMARY : ASK_SECONDARY_BUTTON} {...button} />;

function RequestThing({ row, view, only }: { row: InboxRow; view: InboxView; only: boolean }) {
  const asker = useInboxAsker(row), { openInChat } = useInboxActions(view), { title } = row.origin!;
  const show = () => openInChat(row);
  return <Thing asker={asker} line={t("inbox.waits.needs", { name: row.from.name })} place={{ label: t("inbox.in", { title }), hint: t("inbox.openOrigin", { title }), open: show }} title={textOf(row)}
    action={<Act only={only} onClick={show}>{t("inbox.waits.answer")}</Act>} />;
}

function FixThing({ item, only }: { item: NeedsYouItem; only: boolean }) {
  const names = useWaitingNames(), open = useOpenAt(), { dispatch } = useStoreRef();
  const botId = "botId" in item ? item.botId : item.botIds[0]!, bot = useStoreSelector((state) => state.bots.find((one) => one.id === botId));
  const name = bot?.name ?? t("needsYou.aBot"), asks = item.kind === "question";
  const others = "botIds" in item ? item.botIds.length - 1 : 0;
  const show = item.threadId ? { label: t(asks ? "inbox.waits.answer" : "inbox.waits.show"), run: () => open(botId, item.threadId!, asks ? item.id : undefined) } : null;
  const action = item.kind === "signed-out" ? { label: t("chat.notice.signIn"), run: () => dispatch(openEngineSettings(item.instanceId)) }
    : item.kind === "connection" ? { label: t("inbox.waits.reconnect"), run: () => dispatch({ type: "togglePlugins", open: true }) } : show;
  const stops = t(others > 1 ? "inbox.fix.stops" : others === 1 ? "inbox.fix.stopsTwo" : "inbox.fix.stopsOne", { bot: name, count: others });
  return <Thing asker={asks ? bot : undefined} line={asks ? t("ask.header.asks", { name }) : undefined} title={fixLine(item, name, names.engine)}
    subtitle={asks ? undefined : item.kind === "usage-limit" ? botLineText(item) : stops}
    action={action && <Act only={only} onClick={action.run}>{action.label}</Act>} />;
}

function WorkThing({ item, you, only }: { item: BoardItem; you: string | null; only: boolean }) {
  const names = useWaitingNames(), open = useOpenAt(), { busy, problem, change } = useWorkChange();
  const group = useStoreSelector((state) => state.groups.find((one) => one.id === item.groupId));
  const title = group && groupDisplayName(group), show = () => open(item.groupId, item.threadId);
  const ask = workAsk(item, you), last = item.handoff?.deliveries.at(-1);
  const giver = names.bot(item.createdBy.id ?? "") ?? item.createdBy.name;
  const line = ask === "review" ? t("home.asksApproval", { name: last ? names.bot(last.by) ?? last.by : giver })
    : ask === "returned" ? t("home.changesBy", { name: last?.reviewer ?? giver })
      : ask === "question" ? t("ask.header.asks", { name: names.bot(item.holder?.botId ?? "") ?? giver })
        : t(item.createdBy.id === you ? "inbox.work.own" : "inbox.work.gave", { name: giver });
  const said = ask === "review" ? last?.text : ask === "returned" ? last?.feedback : ask === "question" ? item.question?.text : undefined;
  const act = { only, disabled: busy }, send = (body: Parameters<typeof change>[1]) => () => void change(item.threadId, body);
  return (
    <Thing line={line} place={title === undefined ? undefined : { label: t("inbox.in", { title }), hint: t("inbox.openOrigin", { title }), open: show }} title={item.title}
      subtitle={said && said !== last?.file?.path ? <span className="line-clamp-4 whitespace-pre-wrap">{said}</span> : undefined}
      action={ask === "question" ? <Act {...act} onClick={show}>{t("inbox.waits.answer")}</Act> : undefined}>
      {ask === "review" && last?.file && <div className="mt-2"><TeamDownload file={last.file} className="bg-ink/[0.06] rounded-xl hover:bg-ink/[0.1] hover:no-underline" /></div>}
      {problem && <AskError>{problem}</AskError>}
      {ask !== "question" && <div data-ask-actions="" className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {item.handoff && <button type="button" onClick={() => openInboxWork({ threadId: item.threadId })} className={ask === "returned" ? ASK_SECONDARY_BUTTON : ASK_QUIET_ANSWER}>{t("inbox.waits.show")}</button>}
        {ask === "review" && <Act {...act} onClick={send({ action: "approve", expectedAt: item.updatedAt })}>{t("home.approve")}</Act>}
        {ask === "assigned" && (item.handoff ? <Act {...act} onClick={send({ action: "accept", expectedAt: item.updatedAt })}>{t("home.accept")}</Act>
          : <Act {...act} onClick={send({ move: "done" })}>{t("inbox.work.done")}</Act>)}
      </div>}
    </Thing>
  );
}

/** What waits on the person outside the lines above: each thing on its own card, with its answer there. */
export function WaitingCards({ waiting, view, you }: { waiting: readonly Waiting[]; view: InboxView; you: string | null }) {
  const [all, setAll] = useState(false);
  if (!waiting.length) return null;
  const only = waiting.length === 1;
  const shown = all ? waiting : waiting.slice(0, SHOWN), more = waiting.length - shown.length;
  return (
    <section data-inbox-card="open" aria-label={t(waiting.length === 1 ? "teamList.needYouOne" : "teamList.needYou", { count: waiting.length })} className="my-1 flex w-full max-w-[560px] flex-col items-start gap-3">
      {shown.map((one) => (
        <div key={`${one.kind}:${one.id}`} data-waiting={one.kind} className="w-full">
          {one.kind === "request" ? <RequestThing row={one.row} view={view} only={only} />
              : one.kind === "fix" ? <FixThing item={one.item} only={only} />
              : one.kind === "work" ? <WorkThing item={one.item} you={you} only={only} />
                : <AskThing row={one.row} view={view} />}
        </div>
      ))}
      {more > 0 && <button type="button" data-waiting-more={more} onClick={() => setAll(true)} className="-ms-2 rounded-full px-3 py-1 text-[14px] leading-5 text-ink-tertiary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-11">{t("teamList.more", { count: more })}</button>}
    </section>
  );
}
