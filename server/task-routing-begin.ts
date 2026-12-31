import type { TaskRoutingTiers } from "../shared/model-routing.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { DirectTurnDispatchClaim } from "./host/dispatch-claims.ts";
import { isLimitFailure } from "./task-routing.ts";
import { holdTaskModel, limitHoldUntil } from "./task-routing-limits.ts";
import { resolveTaskRoutedTurn, type TaskRouteTurn } from "./task-routing-turn.ts";
import { TurnUsageLimitRefusedError } from "./contracts.ts";

type Claims = {
  get(threadId: string): DirectTurnDispatchClaim | undefined;
  set(threadId: string, claim: DirectTurnDispatchClaim): unknown;
  delete(threadId: string): unknown;
};

/** Hold the thread's capacity slot while Auto picks a model, so another send cannot pass the same check. */
export async function routeTurnHoldingSlot(
  claims: Claims,
  claim: DirectTurnDispatchClaim,
  input: Parameters<typeof resolveTaskRoutedTurn>[0],
): Promise<TaskRouteTurn> {
  claims.set(claim.threadId, claim);
  try {
    return await resolveTaskRoutedTurn(input);
  } finally {
    if (claims.get(claim.threadId)?.id === claim.id) claims.delete(claim.threadId);
  }
}

export function noteTaskRouteLimit(error: unknown, selection: Pick<ModelSelection, "instanceId" | "model">): boolean {
  if (!(error instanceof TurnUsageLimitRefusedError) && !isLimitFailure(error)) return false;
  const resetsAt = error instanceof TurnUsageLimitRefusedError ? error.resetsAt : undefined;
  holdTaskModel(selection, limitHoldUntil(resetsAt));
  return true;
}

export function taskRouteRetryAvailable(
  tiers: TaskRoutingTiers | undefined,
  failed: Pick<ModelSelection, "instanceId" | "model">,
  attempts: readonly Pick<ModelSelection, "instanceId" | "model">[] | undefined,
): boolean {
  if ((attempts?.length ?? 0) >= 2) return false;
  return [tiers?.free, tiers?.daily, tiers?.advanced].some((selection) =>
    selection && (selection.instanceId !== failed.instanceId || selection.model !== failed.model)
    && !(attempts ?? []).some((tried) => tried.instanceId === selection.instanceId && tried.model === selection.model));
}
