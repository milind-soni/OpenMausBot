import { useEffect, useState } from "react";
import type { Bot, Group, Message } from "@/state/store";
import { isPlaceId } from "@/lib/place-chat";
import { ChatFeedback } from "./ChatFeedback";
import type { FeedbackResponse } from "../../../shared/chat-feedback";
import { api } from "@/state/api";
import { feedbackDelivered, feedbackTarget, type FeedbackCandidate, type FeedbackOffer } from "@/lib/chat-feedback";

interface FeedbackContext {
  messages: readonly Message[];
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  threadId: string;
  team: boolean;
  eligibleTurn: boolean;
  replyToId?: string;
}

export function useChatFeedback({ messages, bot, group, members, threadId, team, eligibleTurn, replyToId }: FeedbackContext) {
  const [candidate, setCandidate] = useState<FeedbackCandidate>();
  const [feedback, setFeedback] = useState<FeedbackOffer>();
  const targetBot = candidate && candidate.threadId === threadId && candidate.team === team &&
    feedbackDelivered(candidate, messages) ? (group ? members?.find(m => m.id === candidate.botId) : bot) : undefined;
  const delivered = candidate && targetBot?.id === candidate.botId && targetBot.memoryEnabled !== false ? candidate : undefined;
  const feedbackBot = feedback && feedback.sendId === delivered?.sendId ? targetBot : undefined;
  useEffect(() => {
    if (!delivered) return;
    const { botId, threadId, sendId, answerId } = delivered;
    const stop = new AbortController();
    void api<FeedbackResponse>("/api/chat-feedback", {
      method: "POST", body: JSON.stringify({ botId, threadId, sendId, answerId }), signal: stop.signal, timeoutMs: 30000,
    }).then(({ draft }) => {
      if (!stop.signal.aborted && typeof draft === "string") setFeedback({ ...delivered, draft });
    }).catch(() => {});
    return () => stop.abort();
  }, [delivered]);
  function checkFeedback(sendId: string, body: string, eligible: boolean) {
    setFeedback(undefined);
    const answer = eligible && eligibleTurn ? feedbackTarget(messages, replyToId) : undefined;
    const target = group ? members?.find(m => m.id === answer?.from?.botId) : bot;
    if (!answer || !target || target.memoryEnabled === false || isPlaceId(target.id) ||
        (answer.from && answer.from.botId !== target.id)) {
      setCandidate(undefined);
      return;
    }
    setCandidate({ botId: target.id, threadId, answerId: answer.id, sendId, team, text: body });
  }
  const feedbackPrompt = feedback && feedbackBot
    ? <ChatFeedback key={feedback.sendId} offer={feedback} name={feedbackBot.name} onClose={() => setCandidate(current => current?.sendId === feedback.sendId ? undefined : current)} />
    : null;
  return { checkFeedback, feedbackPrompt };
}
