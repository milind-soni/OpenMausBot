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

export interface RestartAsks {
  /** The runtime's restartCut: `first` (the memory freeze's) wins; then a turn the restart cut while it waited on an
   * approval ends with WAITING_AT_RESTART in place of running again. Either way its open approvals are closed. */
  cut: RestartCut;
  /** Closes the approvals still open in a turn the restart cut as restarted, and says whether that turn waited on one
   * (a clean stop may have closed them already). A card that cannot be written stays open but still counts. */
  close: (threadId: string, startedAt: number | undefined) => boolean;
}

export function restartCutAsks(deps: {
  first: RestartCut;
  lines: (threadId: string) => readonly Line[];
  closeCard: (threadId: string, messageId: string, card: OptionCardData) => void;
  log?: (line: string) => void;
}): RestartAsks {
  const log = deps.log ?? ((line: string) => console.error(line));
  const close: RestartAsks["close"] = (threadId, startedAt) => {
    if (startedAt === undefined) return false;
    const waiting = deps.lines(threadId).filter((line) => (line.at ?? 0) >= startedAt && line.id && (line.card?.restarted || openApproval(line.card)));
    for (const line of waiting) {
      if (!openApproval(line.card)) continue;
      try { deps.closeCard(threadId, line.id!, line.card); } catch (error) { log(`restart: approval ${line.id} in ${threadId} could not be closed: ${errorText(error)}`); }
    }
    return waiting.length > 0;
  };
  return {
    close,
    cut: (threadId, startedAt) => {
      const first = deps.first(threadId, startedAt);
      return close(threadId, startedAt) && first === null ? WAITING_AT_RESTART : first;
    },
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function resumedLineTool() {
  return runtimeNoticeTool({ message: chatNotice("chat.notice.resumingAfterRestart"), text: { key: "chat.notice.resumingAfterRestart" } });
}

interface CardStore {
  messagesFor(threadId: string): readonly Pick<Message, "id" | "card">[];
  patchMessage(threadId: string, messageId: string, patch: { card: OptionCardData }): unknown;
}

/** At startup, every approval among `rows` still open reads Not answered: what asked it lived only in memory. */
export function closeLeftOpenApprovals(store: CardStore, rows: Iterable<{ threadId: string; messageId: string }>): number {
  let closed = 0;
  for (const { threadId, messageId } of rows) {
    const card = store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
    if (openApproval(card) && store.patchMessage(threadId, messageId, { card: restartedCard(card) })) closed += 1;
  }
  return closed;
}

/** At shutdown, an approval still open (held only in memory) reads Not answered with Retry instead of waiting forever. */
export function closeApprovalsCutByShutdown(asks: Iterable<[string, string]>, cardOf: (threadId: string, messageId: string) => OptionCardData | undefined, close: (threadId: string, messageId: string, card: OptionCardData) => void): void {
  for (const [key, messageId] of asks) {
    const threadId = key.slice(0, key.indexOf(":"));
    try {
      const card = cardOf(threadId, messageId);
      if (openApproval(card)) close(threadId, messageId, restartedCard(card));
    } catch (error) {
      console.error(`shutdown: approval ${messageId} in ${threadId} could not be closed: ${errorText(error)}`);
    }
  }
}
