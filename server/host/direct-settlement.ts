import type { Coordinator, HandoffView, HostTurnResult } from "../coordinator.ts";

import type { Message } from "../store.ts";
import { noRecordedWork, turnEvidence } from "../turn-outcome.ts";

type Settler<T> = { nodeId: string; botApi?: "owner" | "outside"; settle: (result: T) => void };

export function hasDirectRoot(coordinator: Pick<Coordinator, "active">, threadId: string, state: "queued" | "pending"): boolean {
  return coordinator.active().some(node => !node.parentId && !node.groupId && node.threadId === threadId &&
    (node.status === "queued" || (state === "pending" && (node.status === "waiting" || node.status === "resume" || node.checkingReply))));
}

export function settleDirectRoot<T extends HostTurnResult>(
  generation: string,
  outcome: T,
  settlers: Map<string, Settler<T>>,
  coordinator: Pick<Coordinator, "node" | "endTurn">,
  prepare: (node: HandoffView | undefined, generation: string, outcome: T) => T,
): void {
  const settler = settlers.get(generation);
  settlers.delete(generation);
  const node = coordinator.node(settler?.nodeId ?? generation);
  const result = prepare(node, generation, outcome);
  if (settler) {
    settler.settle(result);
    const settleApiCall = settler.botApi && !result.cap && (result.stalled ? settler.botApi === "owner" : result.ok || !result.cards);
    if (settler.nodeId !== generation || (!node?.goalRunId && !settleApiCall)) return;
  }
  if (node && !node.parentId && (node.status === "source" || node.status === "running")) coordinator.endTurn(generation, result);
}

type DirectTurnOutcome = HostTurnResult & { turnId?: string; stallNoticeId?: string };
type ResultDeps = {
  computerParks: Map<string, string>; parkedSeats: Map<string, string>; parkedNodesToReconcile: Set<string>;
  rows: (node: HandoffView) => Message[]; cards: (node: HandoffView) => Array<{ id: string; waits: string }>;
  stopCards: (threadId: string, ids: ReadonlySet<string>) => void; verified: (botId: string, threadId: string) => void;
  computerFreeNote: string;
  resultFailure?: (node: HandoffView, outcome: DirectTurnOutcome) => string | undefined;
};

/** Prepare the result of a direct coordination turn, including its parked cards and computer seat. */
export function prepareHostTurnResult(node: HandoffView | undefined, generation: string, outcome: DirectTurnOutcome, d: ResultDeps): DirectTurnOutcome {
  const seat = d.computerParks.get(generation);
  d.computerParks.delete(generation);
  if (!node) return outcome;
  const rows = d.rows(node), result: DirectTurnOutcome = { ...outcome, evidence: { ...outcome.evidence, ...turnEvidence(rows) } };
  if (outcome.ok && !node.groupId) d.verified(node.botId, node.threadId);
  const cards = d.cards(node);
  if (result.stalled) d.stopCards(node.threadId, new Set(cards.map(card => card.id)));
  if (outcome.cleanEngineExit) result.cleanEngineExit = !node.goalRunId && !cards.length && !seat && noRecordedWork(rows, node.startedAt ?? node.createdAt, outcome.stallNoticeId);
  if (node.goalRunId) return result;
  if (seat) {
    d.parkedSeats.set(node.id, seat);
    // A seat wait is not work: progress-unknown, never a no-progress strike.
    const { okToolCalls: _unknown, ...evidence } = result.evidence ?? {};
    return { ...result, evidence, cap: { note: d.computerFreeNote } };
  }
  if (result.cap || result.stalled) return result;
  if (!cards.length) {
    const problem = result.ok && d.resultFailure?.(node, result);
    return problem ? { ...result, ok: false, stalled: true, text: problem } : result;
  }
  d.parkedNodesToReconcile.add(node.id);
  return { ...result, cards: { question: `Waiting on the person: ${cards.map(card => card.waits).join("; ")}`, ids: cards.map(card => card.id) } };
}
