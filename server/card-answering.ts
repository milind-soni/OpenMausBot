import type { DecisionVia } from "./decision-log.ts";
import type { Message, Store } from "./store.ts";

type AnsweredBy = NonNullable<NonNullable<Message["card"]>["answeredBy"]>;
type Card = { requestId?: string; answeredBy?: { kind: string; person?: string } };

export interface CardAnsweringDeps<Auth> {
  store(): Pick<Store, "messagesFor" | "patchMessage">;
  answererFor(auth: Auth): AnsweredBy;
  /** Who a lending turn may take the answer from while `answeredBy` is not written yet. */
  personFor(auth: Auth): string | undefined;
  withActor(auth: Auth, work: () => Promise<unknown>, via?: DecisionVia): Promise<unknown>;
}

export function createCardAnswering<Auth>(deps: CardAnsweringDeps<Auth>) {
  const inFlight = new Map<string, string | undefined>();

  function cardAnswerer(card: Card): string | undefined {
    if (card.answeredBy) return card.answeredBy.kind === "session" ? card.answeredBy.person : undefined;
    return card.requestId ? inFlight.get(card.requestId) : undefined;
  }

  async function answeringCardAs(auth: Auth, threadId: string, requestId: string, work: () => Promise<unknown>, via?: DecisionVia): Promise<void> {
    const messageFor = () => deps.store().messagesFor(threadId).find((message) => message.card?.requestId === requestId);
    const before = messageFor()?.card;
    const open = Boolean(before && !before.answered && !before.dismissed && !before.expired);
    const delivering = open && !inFlight.has(requestId);
    if (delivering) inFlight.set(requestId, deps.personFor(auth));
    try {
      await deps.withActor(auth, work, via);
    } finally {
      const message = open ? messageFor() : undefined;
      const card = message?.card;
      if (message && card && !card.answeredBy && card.answered !== "unavailable" && (card.answered || card.dismissed)) {
        deps.store().patchMessage(threadId, message.id, { card: { ...card, answeredBy: { ...deps.answererFor(auth), ...(via ? { via } : {}) } } });
      }
      if (delivering) inFlight.delete(requestId);
    }
  }

  return { cardAnswerer, answeringCardAs };
}
