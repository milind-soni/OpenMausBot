import { useEffect, useState, type ReactNode } from "react";
import { Check, ExternalLink } from "lucide-react";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { holdsCredential } from "../../../shared/redact";
import { useKeepDraft } from "@/hooks/use-keep-draft";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { keptDraft, keptRefusal, onSendRefused, sendDraft, type DraftSpot } from "@/lib/kept-drafts";
import { isTechnicalError } from "@/lib/plain-error";
import { ApiError } from "@/state/api";
import type { Bot } from "@/state/store";
import { refreshInbox, replyToInboxRow, settleInboxRow } from "@/state/inbox";
import { ASK_QUIET_ANSWER, AskError, AskReply } from "../AskCard";
import { ELEVATED_CARD } from "../elevated";
import { pendingApprovals, PendingApprovalActions, PendingApprovalPanel } from "../PendingApproval";
import { ConnectorCard } from "../ConnectorCard";
import { QuestionCard } from "../QuestionCard";
import { SecretRequestCard } from "../SecretRequestCard";
import { SignInRequestCard } from "../SignInRequestCard";
import { asMessage, singleQuestion, type InboxAnswerKind } from "./inbox-answer";
import { InboxQuestionAnswer } from "./InboxQuestionAnswer";
import { answerThread, wordsAsk } from "./inbox-view";
import { useInboxActions } from "./use-inbox-actions";

interface AnswerProps { view: InboxView; row: InboxRow; threadId: string | null; asker?: Bot }

function QuestionAnswer({ view, row, threadId, asker }: AnswerProps) {
  const { answer } = useInboxActions(view);
  const question = singleQuestion(row);
  if (!threadId) return null;
  if (!question) return <QuestionCard threadId={threadId} asker={asker} message={asMessage(row)} />;
  return <InboxQuestionAnswer row={row} threadId={threadId} question={question} asker={asker}
    onAnswer={(response, failed) => { answer(row, response, failed); settleInboxRow(row); }} />;
}

function ApprovalAnswer({ row, threadId, asker }: AnswerProps) {
  const approval = threadId ? pendingApprovals([asMessage(row)])[0] : undefined;
  if (!approval || !threadId) return null;
  return (
    <div className={cn("rounded-[18px]", ELEVATED_CARD)}>
      <PendingApprovalPanel pending={approval} count={1} index={0} botName={asker?.name ?? row.from.name} asker={asker} threadId={threadId}
        actions={<PendingApprovalActions part="primary" tag="inbox" pending={approval} threadId={threadId} bot={asker} onCancelTurn={() => {}} />} />
    </div>
  );
}

function ReviewAnswer({ view, row }: AnswerProps) {
  const { openInChat } = useInboxActions(view);
  return (
    <div className="space-y-2">
      <p className="text-[13px] text-ink-secondary">{t("inbox.reviewInChat")}</p>
      <button type="button" onClick={() => openInChat(row)} className={ASK_QUIET_ANSWER}><ExternalLink size={15} aria-hidden="true" />{t("inbox.action.openInChat")}</button>
    </div>
  );
}

function settleCardRow(row: InboxRow): void {
  settleInboxRow(row);
  void refreshInbox();
}

function PasswordAnswer({ row, threadId, asker }: AnswerProps) {
  const botId = row.from.botId;
  return botId && threadId ? <SecretRequestCard botId={botId} color={asker?.color} threadId={threadId} message={asMessage(row)} onSettled={() => settleCardRow(row)} /> : null;
}

function ConnectAnswer({ row, threadId, asker }: AnswerProps) {
  const botId = row.from.botId;
  return botId && threadId ? <ConnectorCard botId={botId} color={asker?.color} threadId={threadId} message={asMessage(row)} onSettled={() => settleCardRow(row)} /> : null;
}

function SignInAnswer({ row, threadId, asker }: AnswerProps) {
  const botId = row.from.botId;
  return botId && threadId ? <SignInRequestCard botId={botId} botName={asker?.name ?? row.from.name} color={asker?.color} threadId={threadId} message={asMessage(row)} onSettled={() => settleCardRow(row)} /> : null;
}

function DoneButton({ view, row }: AnswerProps) {
  const { run } = useInboxActions(view);
  if (row.tab !== "info" && !wordsAsk(row)) return null;
  return <button type="button" data-inbox-action="done" onClick={() => run(row, "done")} className={ASK_QUIET_ANSWER}><Check size={15} aria-hidden="true" />{t("common.done")}</button>;
}

function ReplyAnswer(props: AnswerProps) {
  const { view, row, threadId, asker } = props;
  const spot: DraftSpot | null = threadId ? { threadId, id: row.id, part: "reply" } : null;
  const [reply, setReply] = useState(() => (spot ? keptDraft(spot) as string | undefined : undefined) ?? "");
  const keepable = reply && !holdsCredential(reply) ? reply : undefined;
  useKeepDraft(threadId ?? undefined, row.id, "reply", keepable);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(() => (spot && keptRefusal(spot)) ?? null);
  useEffect(() => threadId ? onSendRefused({ threadId, id: row.id, part: "reply" }, (text, reason) => {
    setReply((now) => now || ((text as string | undefined) ?? ""));
    setFailed(reason ?? null);
  }) : undefined, [threadId, row.id]);
  const send = async (text: string) => {
    if (sending) return;
    setSending(true);
    setFailed(null);
    const refused = spot && sendDraft(spot, keepable); // whoever comes back meanwhile must not find it in the box and send it twice
    try {
      await replyToInboxRow(view, row, text);
      setReply("");
    } catch (error) {
      const reason = error instanceof ApiError && !isTechnicalError(error.message) ? error.message : t("ask.error");
      refused?.(reason);
      setFailed(reason);
    } finally {
      setSending(false);
    }
  };
  const prompt = row.replyIn ? t("inbox.reply.inThread", { thread: row.replyIn })
    : row.replyPrivate ? t("inbox.reply.privately", { name: row.from.name }) : t("inbox.reply.placeholder");
  return (
    <div className="space-y-2">
      <AskReply label={prompt} placeholder={prompt} color={asker?.color} value={reply} onChange={setReply}
        onSend={(text) => void send(text)} sending={sending} multiline />
      {failed && <AskError>{failed}</AskError>}
      {row.replyPrivate && <p data-inbox-reply-private className="text-[12px] leading-4 text-ink-secondary">{t("inbox.reply.cantPost", { name: row.from.name })}</p>}
      <DoneButton {...props} />
    </div>
  );
}

const ANSWERS: Record<InboxAnswerKind, (props: AnswerProps) => ReactNode> = {
  question: QuestionAnswer,
  approval: ApprovalAnswer,
  review: ReviewAnswer,
  password: PasswordAnswer,
  "sign-in": SignInAnswer,
  connect: ConnectAnswer,
  reply: ReplyAnswer,
  none: DoneButton,
};

export function InboxAnswer({ kind, view, row, asker }: { kind: InboxAnswerKind; view: InboxView; row: InboxRow; asker?: Bot }) {
  const Answer = ANSWERS[kind];
  return <div data-inbox-answer-kind={kind}><Answer key={row.id} view={view} row={row} threadId={answerThread(view, row)} asker={asker} /></div>;
}
