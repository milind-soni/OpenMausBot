import type { HandoffView } from "../coordinator.ts";

/** Who a person's room line still waits for: `named` its @-names, `waiting` the bots it asked that have had no turn yet,
 * `answering` the one of them whose first turn runs now. A bot another bot handed the work to is in none of them. */
export interface AskedRound { named: readonly string[]; waiting: Set<string>; answering?: string }

export function askedRound(named: Iterable<{ id: string }>, asked: Iterable<{ id: string }>): AskedRound {
  return { named: [...named].map(({ id }) => id), waiting: new Set([...asked].map(({ id }) => id)) };
}

export function askedTurnStarted(round: AskedRound | undefined, botId: string): void {
  if (round) round.answering = round.waiting.delete(botId) ? botId : undefined;
}

/** The person's line this bot is on, when stopping the round and sending the line again asks only bots that have not
 * answered it: the bot was asked by the line itself, the line names no bot that had its turn, and no other bot is on
 * work handed out in the thread, which the stop would end. */
export function askAgainMessage(
  operations: Iterable<{ threadId: string; cancelled: boolean; requestMessageId?: string; asked?: AskedRound }>,
  work: readonly HandoffView[],
  laneRoomThread: (work: HandoffView) => string | undefined,
  threadId: string,
  botId: string,
): string | undefined {
  const operation = [...operations].find((one) => one.threadId === threadId && !one.cancelled && one.asked?.answering === botId);
  const round = operation?.asked;
  const handedOut = (one: HandoffView) => one.parentId !== undefined && (one.groupId ? one.threadId : laneRoomThread(one)) === threadId;
  if (!round || work.some((one) => one.botId !== botId && handedOut(one))) return undefined;
  return round.named.every((id) => id === botId || round.waiting.has(id)) ? operation.requestMessageId : undefined;
}
