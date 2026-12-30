import type { Message } from "@/state/store";
import { isLiveReply } from "@/state/live-reply";
import { sendArrived } from "@/state/optimistic-send";

import type { FeedbackRequest } from "../../shared/chat-feedback";

export type FeedbackCandidate = FeedbackRequest & { team: boolean; text: string };
export type FeedbackOffer = FeedbackCandidate & { draft: string };

export function feedbackTarget(messages: readonly Message[], replyToId?: string) {
  const answer = replyToId ? messages.find(m => m.id === replyToId) :
    messages.findLast(m => m.role === "user" || (m.kind !== "activity" && m.kind !== "digest"));
  if (!answer || answer.role !== "bot" || answer.kind !== "text" || !answer.text?.trim() ||
      isLiveReply(answer) || answer.automated || answer.peerAsk || answer.fromApp || answer.stoppedBy ||
      answer.setupSuggestion || answer.setupRequest || answer.helperIntro || answer.relay) return;
  return answer;
}

export function feedbackDelivered(offer: FeedbackCandidate, messages: readonly Message[]) {
  const sent = messages.findLast(m => m.role === "user");
  return sent?.sendId === offer.sendId && sent.text?.trim() === offer.text.trim() &&
    sendArrived([sent], offer.sendId) && !!feedbackTarget(messages, offer.answerId);
}
