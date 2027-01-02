import type { Message } from "@/state/store";

type Card = NonNullable<Message["card"]>;

/** A provider's or the harness's question to the person: the one card every question is answered with. */
export const isQuestionCard = (card: Message["card"]): boolean =>
  Boolean(card?.requestId && (!card.tool || card.tool === "mcp" || card.tool.startsWith("mcp__")) && (card.requestType === "question" || card.questionRequest));

/** Nobody has answered, and the card still takes an answer. */
export const questionWaits = (card: Card): boolean => !card.answered && !card.expired && !card.stopped;

/** A bot answered the question instead of the person: it blocks nothing, and the person may still give their own answer. */
export const decidedByBot = (card: Card): boolean =>
  card.answeredBy?.kind === "bot" && card.answered === "answer" && !card.dismissed && !card.expired && !card.stopped;
