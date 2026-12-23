import type { Coordinator, HandoffView, HostTurnResult } from "../coordinator.ts";

type Settler<T> = { nodeId: string; botApi?: "owner" | "outside"; settle: (result: T) => void };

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
