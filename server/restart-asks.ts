import { chatNotice, runtimeNoticeTool } from "./chat-notices.ts";
import type { OptionCardData, WireMessage as Message } from "../shared/wire.ts";

export const WAITING_AT_RESTART = "Was waiting on you when OpenMausBot restarted: nothing was approved and nothing more ran. Retry to carry on; it will ask again.";

type Line = Pick<Message, "role" | "at"> & Partial<Pick<Message, "id" | "card">>;
type RestartCut = (threadId: string, startedAt: number | undefined) => string | null;

/** An approval nobody has answered yet - a permission, or a held "Send on your behalf?" call, both kept only in memory -
 * so a restart leaves it unanswerable. Questions and the routine, profile and model proposals (a `requestId` with no
 * `requestType`) stay open: they can still be answered after a restart. */
export function openApproval(card: OptionCardData | undefined): card is OptionCardData {
  return Boolean(card?.requestId && (card.requestType === "permission" || card.outboundRequest) && !card.answered && !card.dismissed && !card.expired);
}

/** A card open when OpenMausBot restarted: nobody answered it, so it holds no answer, and nothing can answer it now. */
export function restartedCard(card: OptionCardData): OptionCardData {
  const closed: OptionCardData = { ...card, restarted: true, dismissed: true, expired: true, options: [] };
  delete closed.answered;
  delete closed.answeredText;
  return closed;
}

/** The runtime's restartCut: `first` (the memory freeze's) wins; then a turn the restart cut while it waited on an
 * approval ends with WAITING_AT_RESTART in place of running again. Cards still open are closed as restarted; a clean
 * stop closed them already. */
export function restartCutAsks(deps: {
  first: RestartCut;
  lines: (threadId: string) => readonly Line[];
  closeCard: (threadId: string, messageId: string, card: OptionCardData) => void;
}): RestartCut {
  const waitingCut: RestartCut = (threadId, startedAt) => {
    if (startedAt === undefined) return null;
    const waiting = deps.lines(threadId).filter((line) => (line.at ?? 0) >= startedAt && line.id && (line.card?.restarted || openApproval(line.card)));
    if (waiting.length === 0) return null;
    for (const line of waiting) if (openApproval(line.card)) deps.closeCard(threadId, line.id!, line.card);
    return WAITING_AT_RESTART;
  };
  return (threadId, startedAt) => deps.first(threadId, startedAt) ?? waitingCut(threadId, startedAt);
}

export function resumedLineTool() {
  return runtimeNoticeTool({ message: chatNotice("chat.notice.resumingAfterRestart"), text: { key: "chat.notice.resumingAfterRestart" } });
}

/** At shutdown, an approval still open (held only in memory) reads Not answered with Retry instead of waiting forever. */
export function closeApprovalsCutByShutdown(asks: Iterable<[string, string]>, cardOf: (threadId: string, messageId: string) => OptionCardData | undefined, close: (threadId: string, messageId: string, card: OptionCardData) => void): void {
  for (const [key, messageId] of asks) {
    const threadId = key.slice(0, key.indexOf(":"));
    const card = cardOf(threadId, messageId);
    if (openApproval(card)) close(threadId, messageId, restartedCard(card));
  }
}
