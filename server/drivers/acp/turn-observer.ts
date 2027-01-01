import type { SendTurnInput } from "../../contracts.ts";
import type { SubagentEntry, SubagentUsage } from "../../../shared/subagents.ts";

/** Subagent lifecycle events a per-turn ACP observer may emit into the thread's runtime stream. */
export type AcpTurnObserverEvent =
  | {
      type: "subagent.started";
      agentId: string;
      parentItemId: string;
      description: string;
      subagentType?: string;
      model?: string;
      prompt?: string;
    }
  | {
      type: "subagent.updated";
      agentId: string;
      model?: string;
      entries?: SubagentEntry[];
      usage?: SubagentUsage;
      liveText?: string;
    }
  | {
      type: "subagent.completed";
      agentId: string;
      status: "done" | "failed";
      output?: string;
    };

export interface AcpTurnObserverContext {
  instanceId: string;
  env: Record<string, string | undefined>;
  turn: SendTurnInput;
  sessionId: () => string | null;
  emit: (event: AcpTurnObserverEvent) => void;
}

export interface AcpTurnObserver {
  /** Inspects a post-filter `session/update` payload for the active turn.
   * Return `null` to suppress the update from the parent feed, or a replacement update object to rewrite it. */
  onUpdate?(
    update: Record<string, any>,
    meta: { sessionId: string | null; rawParams?: Record<string, any> },
  ): Record<string, any> | null | undefined;
  /** Called immediately before `turn.completed` is emitted when the turn settles. */
  onSettle?(outcome: { ok: boolean; stopReason: string | null }): void;
}

export type AcpTurnObserverFactory = (context: AcpTurnObserverContext) => AcpTurnObserver | null | undefined;

export function createAcpTurnObserver(
  factory: AcpTurnObserverFactory | undefined,
  context: AcpTurnObserverContext,
): AcpTurnObserver | undefined {
  return factory?.(context) ?? undefined;
}

export function observeAcpTurnUpdate(
  observer: AcpTurnObserver | undefined,
  update: Record<string, any> | null,
  sessionId: string | null,
  rawParams?: Record<string, any>,
): Record<string, any> | null {
  if (!update) return null;
  if (!observer?.onUpdate) return update;
  const next = observer.onUpdate(update, { sessionId, rawParams });
  return next === undefined ? update : next;
}

export function settleAcpTurnObserver(
  observer: AcpTurnObserver | undefined,
  outcome: { ok: boolean; stopReason: string | null },
): void {
  observer?.onSettle?.(outcome);
}
