import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";

import type { BoardItem, BoardItemPatchBody } from "../../../shared/board";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import { cn } from "@/lib/cn";
import { openEngineSettings } from "@/lib/engine-focus";
import { t } from "@/lib/i18n";
import { useSharedClock } from "@/lib/shared-clock";
import { useShowThreads } from "@/lib/thread-preferences";
import { TOUCH_SCREEN } from "@/lib/use-media-query";
import { botLineText } from "@/lib/transcript-derivations";
import { openInboxWork } from "@/state/inbox";
import { openThread, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "../Avatar";
import { AskError, askPrimary, ASK_QUIET_ANSWER, ASK_SECONDARY_BUTTON, returnFocusToComposer } from "../AskCard";
import { ELEVATED_CARD } from "../elevated";
import { QuestionCard } from "../QuestionCard";
import { TeamDownload } from "../TeamDeliverable";
import { PAGE_SIDE } from "../team/look";
import { dueFact } from "../team/work";
import { useWorkChange } from "../team/work-actions";
import { useWaitingKnown } from "./home-ready";
import { asMessage, answerKindOf } from "./inbox-answer";
import { InboxAnswer } from "./InboxAnswer";
import { answerThread, choiceResponse, textOf } from "./inbox-view";
import { useInboxActions, useInboxAsker } from "./use-inbox-actions";
import { fixLine, isApproval, workAskLine, type Waiting, type WorkAsk } from "./waiting";
import { useWaitingNames } from "./use-waiting";

const SHOWN = 3;

function useOpenAt() {
  const store = useStoreRef(), showThreads = useShowThreads();
  return (botId: string, threadId: string, messageId?: string) => {
    openThread(store.dispatch, { botId, threadId }, store.state(), showThreads);
    if (messageId) store.dispatch({ type: "focusMessage", threadId, messageId });
  };
}

function AccessThing({ row, view }: { row: InboxRow; view: InboxView }) {
  const { answer } = useInboxActions(view), [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null);
  const { name, botName } = row.card!.accessRequest!;
  const say = (label: string) => () => {
    setBusy(true); setFailed(null);
    answer(row, choiceResponse(row, label), (why) => { setBusy(false); setFailed(why); });
  };
  const allow = t("botAccess.request.allow"), notNow = t("botAccess.request.notNow");
  return <Thing title={t("inbox.wants", { name, bot: botName })} actions={<>
    <button type="button" disabled={busy} onClick={say(notNow)} className={ASK_QUIET_ANSWER}>{notNow}</button>
    <Answer disabled={busy} onClick={say(allow)}>{allow}</Answer>
  </>}>{failed && <AskError>{failed}</AskError>}</Thing>;
}

function AskThing({ row, view }: { row: InboxRow; view: InboxView }) {
  const asker = useInboxAsker(row), kind = answerKindOf(row), threadId = answerThread(view, row);
  if (row.card?.accessRequest) return <AccessThing row={row} view={view} />;
  if (kind !== "question" || !threadId) return <InboxAnswer kind={kind} view={view} row={row} asker={asker} />;
  const { kind: from, from: sender, origin } = row;
  return <QuestionCard threadId={threadId} asker={asker} message={{ ...asMessage(row), inbox: { kind: from, from: sender, ...(origin ? { origin } : {}) } }} />;
}

interface Place { label: string; hint: string; open(): void }

function PlaceLink({ place }: { place: Place }) {
  return <button type="button" onClick={place.open} aria-label={place.hint} title={place.hint}
    className="-ms-1 min-w-0 shrink truncate rounded-md px-1 text-ink-tertiary outline-none hover:bg-ink/[0.06] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus">· {place.label}</button>;
}

function Thing({ asker, line, due, place, title, ours, subtitle, file, actions, children }: {
  asker?: Bot;
  line?: string;
  due?: ReactNode;
  place?: Place;
  title: string;
  /** The title is the app's own sentence, not somebody's words. */
  ours?: boolean;
  subtitle?: ReactNode;
  file?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} data-ask-card="pending" data-look="ask-card" className={cn("w-full rounded-[18px] px-4 py-3 text-start", ELEVATED_CARD)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-[min(100%,13rem)] flex-1">
          {line && <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary">
            {asker && <span aria-hidden="true" className="flex shrink-0"><BotAvatar bot={asker} state="happy" size={16} animated={false} motion="none" motionKey={0} label="" /></span>}
            <span className="min-w-0 truncate">{line}</span>
            {due}
            {place && <PlaceLink place={place} />}
          </div>}
          <div dir={ours ? undefined : "auto"} className={cn("text-[15px] font-medium leading-[22px] text-ink [overflow-wrap:anywhere]", PAGE_SIDE)}>{title}</div>
          {subtitle && <div dir="auto" className={cn("mt-0.5 text-[14px] leading-5 text-ink-secondary [overflow-wrap:anywhere]", PAGE_SIDE)}>{subtitle}</div>}
          {file && <div className="mt-2">{file}</div>}
        </div>
        {actions && <div data-ask-actions="" className="ms-auto flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

const Answer = (button: ComponentProps<"button">) => <button type="button" data-waiting-act="" {...askPrimary(undefined)} {...button} />;
const Way = (button: ComponentProps<"button">) => <button type="button" data-waiting-act="" className={ASK_SECONDARY_BUTTON} {...button} />;

function RequestThing({ row, view }: { row: InboxRow; view: InboxView }) {
  const asker = useInboxAsker(row), { openInChat } = useInboxActions(view), { title } = row.origin!;
  const show = () => openInChat(row);
  return <Thing asker={asker} line={t("inbox.waits.needs", { name: row.from.name })} place={{ label: t("inbox.in", { title }), hint: t("inbox.openOrigin", { title }), open: show }} title={textOf(row)}
    actions={<Way onClick={show}>{t("inbox.waits.answer")}</Way>} />;
}

function FixThing({ item }: { item: NeedsYouItem }) {
  const names = useWaitingNames(), open = useOpenAt(), { dispatch } = useStoreRef();
  const botId = "botId" in item ? item.botId : item.botIds[0]!, bot = useStoreSelector((state) => state.bots.find((one) => one.id === botId));
  const name = bot?.name ?? t("needsYou.aBot"), asks = item.kind === "question";
  const others = "botIds" in item ? item.botIds.length - 1 : 0;
  const show = item.threadId ? { label: t(asks && !isApproval(item) ? "inbox.waits.answer" : "inbox.waits.show"), run: () => open(botId, item.threadId!, asks ? item.id : undefined) } : null;
  const action = item.kind === "signed-out" ? { label: t("chat.notice.signIn"), run: () => dispatch(openEngineSettings(item.instanceId)) }
    : item.kind === "connection" ? { label: t("inbox.waits.reconnect"), run: () => dispatch({ type: "togglePlugins", open: true }) } : show;
  const stops = t(others > 1 ? "inbox.fix.stops" : others === 1 ? "inbox.fix.stopsTwo" : "inbox.fix.stopsOne", { bot: name, count: others });
  return <Thing asker={asks ? bot : undefined} line={asks ? t("ask.header.asks", { name }) : undefined} title={fixLine(item, name, names.engine)} ours={!asks}
    subtitle={asks ? undefined : item.kind === "usage-limit" ? botLineText(item) : stops}
    actions={action && <Way onClick={action.run}>{action.label}</Way>} />;
}

function WorkThing({ item, ask, you }: { item: BoardItem; ask: WorkAsk; you: string | null }) {
  const names = useWaitingNames(), openChat = useOpenAt(), { busy, problem, change } = useWorkChange(), now = useSharedClock(60_000);
  const last = item.handoff?.deliveries.at(-1), giver = names.bot(item.createdBy.id) ?? item.createdBy.name, due = dueFact(item, now);
  const line = workAskLine(item, ask, names.bot) ?? (ask === "question" ? t("ask.header.asks", { name: names.bot(item.holder?.botId ?? "") ?? giver })
    : t(item.createdBy.id === you ? "inbox.work.own" : "inbox.work.gave", { name: giver }));
  const said = ask === "review" ? last?.text : ask === "returned" ? last?.feedback : ask === "question" ? item.question?.text : undefined;
  const show = () => openInboxWork({ threadId: item.threadId });
  const send = (body: BoardItemPatchBody, then?: () => void) => () => void change(item.threadId, body).then((changed) => { if (changed) then?.(); });
  const answers = {
    question: <Way onClick={() => openChat(item.groupId, item.threadId)}>{t("inbox.waits.answer")}</Way>,
    returned: <Way onClick={show}>{t("inbox.waits.show")}</Way>,
    review: <Answer disabled={busy} onClick={send({ action: "approve", expectedAt: item.updatedAt })}>{t("home.approve")}</Answer>,
    assigned: item.handoff ? <Answer disabled={busy} onClick={send({ action: "accept", expectedAt: item.updatedAt }, show)}>{t("home.accept")}</Answer>
      : <Answer disabled={busy} onClick={send({ move: "done" })}>{t("inbox.work.done")}</Answer>,
  };
  return (
    <Thing line={line} title={item.title} due={due && <span className={cn("-ms-0.5 shrink-0", due.late && "text-danger")}>· {due.text}</span>}
      subtitle={said && said !== last?.file?.path ? <span className="line-clamp-4 whitespace-pre-wrap">{said}</span> : undefined}
      file={ask === "review" && last?.file && <TeamDownload file={last.file} className="bg-ink/[0.06] rounded-xl hover:bg-ink/[0.1] hover:no-underline" />}
      actions={<>{item.handoff && (ask === "review" || ask === "assigned") && <button type="button" onClick={show} className={ASK_QUIET_ANSWER}>{t("inbox.waits.show")}</button>}{answers[ask]}</>}>
      {problem && <AskError>{problem}</AskError>}
    </Thing>
  );
}

/** What waits on the person: each thing on its own card, with its answer there. Until all of it is known the newest show, and
 * only the card with the focus stays. From then on a card on screen stays where it is: others come in over it while there is
 * room, or join the count, and when the one with the focus is done the next takes it. */
export function WaitingCards({ waiting, view, you }: { waiting: readonly Waiting[]; view: InboxView; you: string | null }) {
  const [all, setAll] = useState(false), order = useRef<readonly string[]>([]), focused = useRef<string | null>(null), section = useRef<HTMLElement>(null);
  const known = useWaitingKnown(), places = order.current.length || !focused.current ? order.current : [focused.current];
  const byKey = new Map(waiting.map((one) => [`${one.kind}:${one.id}`, one])), before = places.filter((key) => byKey.has(key));
  const fresh = [...byKey.keys()].filter((key) => !before.includes(key)), room = all ? fresh.length : Math.max(0, SHOWN - before.length);
  const keys = [...fresh.slice(0, room), ...before], more = fresh.length - Math.min(room, fresh.length);
  useLayoutEffect(() => {
    const was = focused.current, at = was ? order.current.indexOf(was) : -1;
    if (known) order.current = keys;
    if (!was || keys.includes(was)) return;
    focused.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const cards = section.current?.querySelectorAll<HTMLElement>("[data-waiting]");
    if (cards?.length) cards[Math.min(Math.max(at, 0), cards.length - 1)]!.focus({ preventScroll: true });
    else if (!window.matchMedia?.(TOUCH_SCREEN).matches) returnFocusToComposer();
  });
  if (!waiting.length) return null;
  return (
    <section ref={section} data-inbox-card="open" aria-label={t(waiting.length === 1 ? "teamList.needYouOne" : "teamList.needYou", { count: waiting.length })} className="my-1 flex w-full max-w-[560px] flex-col items-start gap-3">
      {more > 0 && <button type="button" data-waiting-more={more} onClick={() => setAll(true)} className="rounded-full px-3 py-1 text-[14px] leading-5 text-ink-tertiary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-11">{t("teamList.more", { count: more })}</button>}
      {keys.map((key) => [key, byKey.get(key)!] as const).map(([key, one]) => (
        <div key={key} data-waiting={one.kind} tabIndex={-1} onFocus={() => { focused.current = key; }} onBlur={() => { focused.current = null; }}
          className="w-full rounded-[18px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
          {one.kind === "request" ? <RequestThing row={one.row} view={view} />
            : one.kind === "fix" ? <FixThing item={one.item} />
              : one.kind === "work" ? <WorkThing item={one.item} ask={one.ask} you={you} />
                : <AskThing row={one.row} view={view} />}
        </div>
      ))}
    </section>
  );
}
