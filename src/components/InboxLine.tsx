// On a Team Cloud: a line in the person's inbox says who it is from and where it came from, with the way back there, and
// what their assistant answered for them. An answer that came back from someone's inbox says who answered.
import { openThread, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { isQuestionCard } from "@/lib/question-card";
import { t } from "@/lib/i18n";
import { useTeamShell } from "@/lib/team-shell";
import { useShowThreads } from "@/lib/thread-preferences";
import type { TeamPerson } from "@/state/team-people";
import { BotAvatar } from "./Avatar";
import { PersonFace } from "./TeamOwner";

const face = (person: { name: string; email: string }): TeamPerson => ({ email: person.email, name: person.name, role: "member" });

/** The face of who a line is from: a teammate's picture, or the bot's avatar. */
export function InboxSender({ from, size = 16 }: { from: NonNullable<Message["inbox"]>["from"]; size?: number }) {
  const bot = useStoreSelector((state) => (from.email ? undefined : state.bots.find((one) => one.id === from.botId)));
  if (from.email) return <PersonFace person={face({ name: from.name, email: from.email })} size={size} />;
  return <BotAvatar bot={bot ?? { name: from.name, color: "blue" }} state="happy" size={size} motion="none" motionKey={0} animated={false} />;
}

/** Where an inbox line came from, as a link that opens it there; none for a line from a conversation the person can't read. */
export function useInboxOrigin(message: Pick<Message, "inbox">): { label: string; hint: string; open(): void } | undefined {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const origin = message.inbox?.origin;
  if (!origin) return undefined;
  return {
    label: t("inbox.in", { title: origin.title }),
    hint: t("inbox.openOrigin", { title: origin.title }),
    open: () => {
      const there = openThread(store.dispatch, { botId: origin.botId, threadId: origin.threadId }, store.state(), showThreads);
      if (there && origin.messageId) store.dispatch({ type: "focusMessage", threadId: origin.threadId, messageId: origin.messageId });
    },
  };
}

/** A question's copy, and an approval's while it waits above the composer, say where they were asked in their own
 * header. */
function headedByItsCard({ inbox, card }: Message): boolean {
  if (inbox?.kind !== "ask") return false;
  return isQuestionCard(card) || Boolean(card?.requestId && card.tool && !card.answered && !card.dismissed && !card.expired);
}

/** Above an inbox line: from whom, through which bot, and the conversation it came from, which a press opens. In a team's
 * own layout a name that is the conversation's own is that link, and a line of the chat's own bot has no caption, so
 * nothing is said twice. */
export function InboxCaption({ message, botId }: { message: Message; botId: string }) {
  const origin = useInboxOrigin(message);
  const once = useTeamShell();
  const item = message.inbox;
  if (!item || headedByItsCard(message) || (once && (item.reason === "shared" || item.from.botId === botId))) return null;
  const who = item.assistant ? t("inbox.assistantOf", { name: item.from.name }) : t("inbox.from", { name: item.from.name });
  const title = once ? item.origin?.title : undefined;
  const link = (words: string, className: string) => origin && (
    <button type="button" onClick={origin.open} aria-label={origin.hint} title={origin.hint}
      className={cn("min-w-0 truncate rounded px-1 hover:bg-inset hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", once && "-mx-1", className)}>
      {words}
    </button>
  );
  return (
    <div data-inbox-line={item.kind} className="-mb-2 flex min-w-0 items-center gap-1.5 pl-0.5 text-[11px] text-ink-tertiary">
      <InboxSender from={item.from} />
      {title === item.from.name ? link(who, "font-medium text-ink-secondary") : <span className="truncate font-medium text-ink-secondary">{who}</span>}
      {item.via && (title === item.via.name ? link(`· ${t("inbox.via", { name: item.via.name })}`, "") : <span className="shrink-0">· {t("inbox.via", { name: item.via.name })}</span>)}
      {origin && title !== item.from.name && title !== item.via?.name && link(`· ${origin.label}`, "")}
    </div>
  );
}

/** Someone shared a bot or a conversation with the person: one line in a team's own layout, which opens it. */
export function SharedLine({ message }: { message: Message }) {
  const origin = useInboxOrigin(message);
  if (!message.inbox) return null;
  return (
    <button type="button" data-shared-line="" disabled={!origin} title={origin?.hint} onClick={origin?.open}
      className="flex w-fit max-w-full items-center gap-2 rounded-lg px-3 text-start text-[13px] leading-5 text-ink-secondary enabled:hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">
      <InboxSender from={message.inbox.from} size={20} />
      <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">{message.text}</span>
    </button>
  );
}

/** Under an inbox line: what the person's assistant answered for them, which a reply corrects. */
export function InboxAnswers({ message }: { message: Message }) {
  const answers = message.inbox?.answers?.filter((answer) => answer.by === "assistant") ?? [];
  if (!answers.length) return null;
  return (
    <div data-inbox-answer className="-mt-1 flex max-w-[min(38rem,100%)] flex-col gap-0.5 rounded-xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
      <span className="text-[11px] font-medium text-ink-tertiary" title={t("inbox.assistantHint")}>{t("inbox.assistantAnswered")}</span>
      {answers.map((answer) => <p key={answer.at} className="whitespace-pre-wrap break-words">{answer.text}</p>)}
      <span className="text-[11px] text-ink-tertiary">{t("inbox.assistantHint")}</span>
    </div>
  );
}

/** Above an answer that came back from someone's inbox: who answered, or that their assistant did. */
export function RelayLabel({ message }: { message: Message }) {
  const relay = message.relay;
  if (!relay || relay.kind === "told") return null;
  return (
    <div className="mb-1 flex items-center gap-1.5 pl-0.5" data-relay={relay.kind}>
      <PersonFace person={face(relay)} size={16} />
      <span className="text-[11px] font-medium text-ink-secondary">{t(relay.kind === "assistant" ? "relay.assistant" : "relay.reply", { name: relay.name })}</span>
    </div>
  );
}
