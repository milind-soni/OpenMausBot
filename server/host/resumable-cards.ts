import type { OptionCardData } from "../../shared/wire.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import type { Message, Store } from "../store.ts";
import { WAIT_CARD_CLOSED_REASON } from "./handoff-sent.ts";

function decision(card: OptionCardData | undefined): { kind: string; request: { result?: unknown; resumed?: boolean } } | null {
  if (card?.teamSetupRequest) return { kind: "team setup decision", request: card.teamSetupRequest };
  if (card?.mcpRequest) return { kind: "MCP server decision", request: card.mcpRequest };
  if (card?.skillBatch) return { kind: "skill batch decision", request: card.skillBatch };
  if (card?.skillRequest && !card.skillRequest.postTurnReview && !card.skillRequest.allBots && !card.skillRequest.teammates && (card.skillRequest.action === "create" || card.skillRequest.action === "update")) {
    return { kind: "skill decision", request: card.skillRequest };
  }
  return null;
}

/** Stop ends the work that asked, so nothing can answer its decision card any more. Null when the card is no such card
 * or is already settled. */
export function closedByStop(card: OptionCardData | undefined): OptionCardData | null {
  if (!card || !decision(card) || card.answered || card.dismissed || card.expired) return null;
  return { ...card, answered: "unavailable", dismissed: true };
}

/** The cards since `since` that a parked turn waits on, and what each waits for. In a room (`memberId`) only this
 * member's cards: one member's park never swallows another's. */
export function resumableCards(store: Pick<Store, "activePath">, threadId: string, since: number, memberId?: string): Array<{ id: string; waits: string }> {
  const open: Array<{ id: string; waits: string }> = [];
  const path = store.activePath(threadId).filter((message) => message.at >= since && (memberId === undefined || message.from?.botId === memberId));
  for (const message of path) {
    const card = message.card;
    const waited = decision(card);
    const skillDecision = Boolean(card && waited?.kind.startsWith("skill ") && !card.autoApplied && (card.answered === "allow" || card.answered === "deny"));
    if (card && waited && !waited.request.resumed && (waited.request.result || skillDecision || (!card.answered && !card.dismissed && !card.expired))) {
      open.push({ id: message.id, waits: `${waited.kind}: ${card.title}` });
      continue;
    }
    const connector = message.connector;
    // An MCP Sign in card set aside before the turn parked is still answered ("didn't sign in"); an app's card is not.
    if (connector && !connector.signedOut && !connector.resumed && !connector.superseded && !connector.stopped && (!connector.dismissed || connector.source === "mcp")) {
      open.push({ id: message.id, waits: `connect ${connector.label}` });
      continue;
    }
    const secret = message.secret;
    if (secret && !secret.resumed && !secret.superseded && !secret.stopped) {
      open.push({ id: message.id, waits: `provide ${secret.label}` });
      continue;
    }
    const signIn = message.signIn;
    if (signIn && !signIn.resumed && !signIn.superseded && !signIn.answeredInChat && !signIn.stopped) {
      open.push({ id: message.id, waits: signIn.instruction || `sign in to ${signIn.site}` });
    }
  }
  return open;
}

/** Whether any of these parked-on cards, on any branch, can still be answered or still has an answer for the turn to hear. */
export function anyCardLive(store: Pick<Store, "messagesFor">, threadId: string, ids: readonly string[]): boolean {
  const open = new Set(resumableCards({ activePath: (id) => store.messagesFor(id) as ReturnType<Store["activePath"]> }, threadId, 0).map((card) => card.id));
  return ids.some((id) => open.has(id));
}

/** Retires a card whose answer the bot got another way, and ends the turn that waited on it. That turn must be the
 * person's own request with nothing handed on, while a later line of theirs runs: that line's turn has the conversation
 * and goes on with the task. Any other turn hears only the card, so the card stays. */
export function retireCard(store: Pick<Store, "messagesFor">, coordinator: Pick<Coordinator, "inThread" | "children" | "releaseParked">,
  threadId: string, id: string, retire: () => void): void {
  const open = coordinator.inThread(threadId, { open: true });
  const theirs = (node: HandoffView) => node.parentId === undefined && node.sourceMessageId !== undefined;
  const goesOn = open.some((node) => theirs(node) && (node.status === "source" || node.status === "running"));
  const parked = open.filter((node) => node.status === "waiting" && node.cards?.includes(id));
  if (parked.some((node) => !goesOn || !theirs(node) || coordinator.children(node.id).length > 0)) return;
  retire();
  for (const node of parked) if (!anyCardLive(store, threadId, node.cards ?? [])) coordinator.releaseParked(node.id, WAIT_CARD_CLOSED_REASON);
}

/** The cards that close when this thread is stopped: those its parked work waits on. A stop of one hand-off ends only that
 * one, so work parked beside it keeps its cards. */
export function cardsToStop(coordinator: Pick<Coordinator, "active" | "stoppingOneHandoff">, threadId: string): Set<string> {
  if (coordinator.stoppingOneHandoff()) return new Set();
  return new Set(coordinator.active().filter((node) => node.threadId === threadId && (node.status === "waiting" || node.status === "queued")).flatMap((node) => node.cards ?? []));
}

/** Stop only the cards that belong to the retiring turn. */
export function stopResumableCards(store: Pick<Store, "messagesFor" | "patchMessage">, threadId: string, ids: ReadonlySet<string>, settleHelp: (id: string) => void, releaseBatch: (thread: string, message: Message, card: OptionCardData) => void): void {
  if (!ids.size) return;
  for (const message of store.messagesFor(threadId)) {
    if (!ids.has(message.id)) continue;
    if (message.secret) store.patchMessage(threadId, message.id, { secret: { ...message.secret, stopped: true } });
    else if (message.connector) store.patchMessage(threadId, message.id, { connector: { ...message.connector, stopped: true } });
    else if (message.signIn) { store.patchMessage(threadId, message.id, { signIn: { ...message.signIn, stopped: true } }); settleHelp(message.id); }
    else {
      const closed = closedByStop(message.card);
      if (closed) { store.patchMessage(threadId, message.id, { card: closed }); releaseBatch(threadId, message, closed); }
    }
  }
}
