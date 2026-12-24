import { useState } from "react";
import { X } from "lucide-react";
import { visibleMessages, type Message } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { mcpRequestActionLabel } from "@/lib/mcp-request-label";
import { isPersistentQuestionCard, parseChoices } from "../../shared/ask-question";
import { ASK_QUIET_BUTTON, AskCard, AskChoices, AskReply, AskSettledLine, returnFocusToComposer, settledAnswer } from "./AskCard";
import { ExpandableText } from "./ExpandableText";

const MAX_CHOICES = 6;

export function isOnboardingCard(message: Message): boolean {
  return message.kind === "options" && !!message.card && !message.card.requestId;
}

export function shouldHideOnboardingCard(message: Message, transcript: Message[]): boolean {
  if (!isOnboardingCard(message) || !message.card) return false;
  if (message.card.dismissed || message.card.answered) return true;
  const index = transcript.findIndex((entry) => entry.id === message.id);
  if (index < 0) return false;
  return transcript.slice(index + 1).some((later) => later.role === "user" && later.kind === "text");
}

export function canDismissOptionCard(card: NonNullable<Message["card"]>): boolean {
  if (card.requestId && isPersistentQuestionCard(card)) return card.answered === "answer" && !card.dismissed;
  return true;
}

/** A card of choices that is not a bot's own question: a first-run quiz, an offer to switch engines, a watcher's note. */
export function OptionCard({
  botId,
  threadId,
  message,
  groupId,
}: {
  botId: string;
  threadId?: string;
  message: Message;
  groupId?: string;
}) {
  const [custom, setCustom] = useState("");
  const card = message.card;
  const dispatch = useStoreDispatch();
  const { botColor, hiddenOnboarding, quiet } = useStoreSelector((state) => {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    const panel = state.forkPanel;
    const transcript = panel && panel.threadId === threadId && panel.kind === (groupId ? "group" : "bot") && panel.ownerId === (groupId ?? botId)
      ? visibleMessages(panel)
      : groupId
        ? state.groups.find((group) => group.id === groupId && group.threadId === threadId)?.messages ?? []
        : bot && (!threadId || bot.threadId === threadId) ? visibleMessages(bot) : [];
    const index = transcript.findIndex((entry) => entry.id === message.id);
    return {
      botColor: bot?.color,
      hiddenOnboarding: shouldHideOnboardingCard(message, transcript),
      quiet: Boolean(card && !card.answered && index >= 0 && transcript.slice(index + 1).some((later) => later.role === "user" && later.kind === "text")),
    };
  }, sameFields);
  // Full thread, not the mounted window: a search-focus slice can omit the later message that hides this quiz.
  if (!card || hiddenOnboarding || (card.requestId && card.dismissed && card.answered)) return null;

  const options = parseChoices(card.options, MAX_CHOICES) ?? [];
  const optionLabel = (option: string): string => {
    if (!card.mcpRequest) return option;
    if (option === "Cancel") return t("mcp.cancel");
    return option === options[0] ? mcpRequestActionLabel(card.mcpRequest.action) : option;
  };
  const labels = options.map(optionLabel);

  const answer = (text: string) => {
    if (!text.trim()) return;
    dispatch({ type: "answerCard", botId, threadId, messageId: message.id, answer: text.trim(), groupId });
    if (card.requestId) returnFocusToComposer();
  };

  const dismiss = canDismissOptionCard(card)
    ? () => dispatch({ type: "dismissCard", botId, threadId, messageId: message.id, groupId })
    : undefined;

  if (card.requestId && card.answered) {
    const closed = !card.answeredText && (card.answered === "deny" || card.answered === "unavailable");
    const picked = closed ? undefined : card.answeredText ?? (card.answered === "answer" || card.answered === "allow" ? "" : card.answered);
    return (
      <AskSettledLine
        ariaLabel={card.title}
        tone={picked === undefined ? "closed" : "done"}
        action={dismiss && (
          <button type="button" onClick={dismiss} aria-label={t("onboarding.card.dismiss")} title={t("onboarding.card.dismiss")} className={cn(ASK_QUIET_BUTTON, "w-7 px-0")}>
            <X size={14} />
          </button>
        )}
      >
        {closed ? t("question.status.closed") : picked ? settledAnswer(optionLabel(picked), labels) : <span>{card.title} · {t("question.status.answered")}</span>}
      </AskSettledLine>
    );
  }

  return (
    <AskCard
      ariaLabel={card.title}
      title={card.title}
      explanation={card.subtitle ? <ExpandableText text={card.subtitle} className="text-[14px] leading-5 text-ink-secondary" /> : undefined}
      onDismiss={dismiss}
      dismissLabel={t("onboarding.card.dismiss")}
    >
      {options.length > 0 && (
        <AskChoices
          choices={labels.map((label) => ({ label }))}
          label={card.title}
          picked={card.answeredText ?? card.answered ? [optionLabel(card.answeredText ?? card.answered!)] : []}
          disabled={Boolean(card.answered)}
          quiet={quiet}
          onPick={(label) => answer(options[labels.indexOf(label)] ?? label)}
        />
      )}
      {!card.answered && !card.tool && !card.fixedOptions && (
        <div className={options.length > 0 ? "mt-2" : undefined}>
          <AskReply
            label={t("onboarding.card.custom")}
            placeholder={t(options.length ? "question.somethingElse" : "onboarding.card.custom")}
            color={botColor}
            value={custom}
            onChange={setCustom}
            onSend={answer}
          />
        </div>
      )}
    </AskCard>
  );
}
