import type { TaskRoutingModels } from "../shared/model-routing.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { DirectTurnSetupCancelled, type DirectTurnDispatchClaim } from "./host/dispatch-claims.ts";
import { isLimitFailure } from "./task-routing.ts";
import { holdTaskModel, limitHoldUntil } from "./task-routing-limits.ts";
import { resolveTaskRoutedTurn, type TaskRouteTurn } from "./task-routing-turn.ts";
import { TurnUsageLimitRefusedError } from "./contracts.ts";

type Claims = {
  get(threadId: string): DirectTurnDispatchClaim | undefined;
  set(threadId: string, claim: DirectTurnDispatchClaim): unknown;
  delete(threadId: string): unknown;
  released(threadId: string): Promise<void>;
};

/** Hold the thread's capacity slot while Auto picks a model, so another send cannot pass the same check. */
export async function routeTurnHoldingSlot(
  claims: Claims,
  claim: DirectTurnDispatchClaim,
  input: Parameters<typeof resolveTaskRoutedTurn>[0],
  onAbandoned?: () => void,
): Promise<TaskRouteTurn> {
  claims.set(claim.threadId, claim);
  // Stop removes the claim: give up the classifier call, and do not start the turn it was choosing for.
  let selected = false;
  const stopped = new AbortController();
  void claims.released(claim.threadId).then(() => stopped.abort());
  try {
    const routed = await resolveTaskRoutedTurn({ ...input, signal: stopped.signal });
    if (claims.get(claim.threadId)?.id !== claim.id) {
      throw Object.assign(new DirectTurnSetupCancelled("turn stopped while Auto was choosing a model"), { status: 409 });
    }
    selected = true;
    return routed;
  } finally {
    if (claims.get(claim.threadId)?.id === claim.id) claims.delete(claim.threadId);
    if (!selected && !claims.get(claim.threadId)) onAbandoned?.();
  }
}

/** A limit the engine reported after the turn started. The next turn skips this model; this one is not replayed,
 * because it may already have used tools. */
export function noteTaskRouteTurnLimit(
  facts: { limit?: unknown; limitResetsAt?: number },
  detail: string,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): boolean {
  if (facts.limit === undefined && facts.limitResetsAt === undefined && !isLimitFailure(new Error(detail))) return false;
  holdTaskModel(selection, limitHoldUntil(facts.limitResetsAt));
  return true;
}

/** An Auto retry replaces a failed attempt only while nothing has moved on: the same guards as the backup path. */
export function taskRouteMayRetry(now: {
  routed: boolean;
  mayRecover: boolean;
  cardContinuation: boolean;
  stopped: boolean;
  steeredWaiting: boolean;
  settingsUnchanged: boolean;
  latestMessage: boolean;
}): boolean {
  return now.routed && now.mayRecover && !now.cardContinuation && !now.stopped && !now.steeredWaiting
    && now.settingsUnchanged && now.latestMessage;
}

export function noteTaskRouteLimit(error: unknown, selection: Pick<ModelSelection, "instanceId" | "model">): boolean {
  if (!(error instanceof TurnUsageLimitRefusedError) && !isLimitFailure(error)) return false;
  const resetsAt = error instanceof TurnUsageLimitRefusedError ? error.resetsAt : undefined;
  holdTaskModel(selection, limitHoldUntil(resetsAt));
  return true;
}

export function taskRouteRetryAvailable(
  tiers: TaskRoutingModels | undefined,
  failed: Pick<ModelSelection, "instanceId" | "model">,
  attempts: readonly Pick<ModelSelection, "instanceId" | "model">[] | undefined,
): boolean {
  if ((attempts?.length ?? 0) >= 2) return false;
  return [tiers?.free, tiers?.daily, tiers?.advanced].some((selection) =>
    selection && (selection.instanceId !== failed.instanceId || selection.model !== failed.model)
    && !(attempts ?? []).some((tried) => tried.instanceId === selection.instanceId && tried.model === selection.model));
}
