// The kind comes from the card, never the pressed label: a question answered allow/deny is refused and the bot waits out its timeout.
import { QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question";
import { skillRequestBehavior } from "../../shared/skill-request";

interface CardKind {
  tool?: string;
}
export interface CardResponse {
  behavior: "allow" | "deny" | "answer";
  message?: string;
  dismiss?: boolean;
}

export type SkillDecisions = { skillDecisions?: Record<string, "allow" | "deny">; reviewedSha256ByStage?: Record<string, string> };

export type RequestDecision = {
  type: "decideRequest";
  threadId: string;
  requestId: string;
  notificationMessageId?: string;
  behavior: "allow" | "deny" | "answer";
  message?: string;
  reviewedSha256?: string;
  alwaysAllow?: { botId: string; key: string };
  always?: boolean;
  rememberCommand?: boolean;
  onError?: (message: string) => void;
} & SkillDecisions;

export function answerResponse(card: CardKind, answer: string): CardResponse {
  if (!card.tool) return { behavior: "answer", message: answer };
  return { behavior: answer === "Deny" ? "deny" : "allow" };
}

/** A batch card is one allow or deny for every request it lists. */
export function skillAnswerResponse(card: CardKind & { skillBatch?: unknown; skillRequest?: unknown }, answer: string): CardResponse {
  if (card.skillBatch) return { behavior: answer === "Deny" ? "deny" : "allow" };
  return card.skillRequest ? { behavior: skillRequestBehavior(answer) } : answerResponse(card, answer);
}

export function skillDecisionFields(action: SkillDecisions) {
  return { ...(action.skillDecisions ? { skillDecisions: action.skillDecisions } : {}), ...(action.reviewedSha256ByStage ? { reviewedSha256ByStage: action.reviewedSha256ByStage } : {}) };
}

export function dismissResponse(card: CardKind): CardResponse {
  if (card.tool) return { behavior: "deny", message: "Dismissed by user." };
  return {
    behavior: "answer",
    message: QUESTION_DISMISS_MESSAGE,
    dismiss: true,
  };
}
