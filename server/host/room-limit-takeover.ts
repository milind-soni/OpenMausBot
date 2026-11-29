import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { ModelSelection, RuntimeEvent } from "../contracts.ts";
import { turnLimitScope } from "../quota-switch.ts";
import type { Store } from "../store.ts";
import { nothingRan, type TurnStops } from "../turn-outcome.ts";
import type { LimitTakeover } from "./limit-takeover.ts";

/** A room member: only the backups the bot has of its own carry it on, since Automatic recovery leaves channels out. */
type Member = { id: string; name: string; modelSelection: ModelSelection; fallback?: ModelSelection[] };
type TurnEnded = Extract<RuntimeEvent, { type: "turn.completed" }>;

export interface RoomLimitTakeoverDeps {
  store: Pick<Store, "activePath">;
  turnStops: Pick<TurnStops, "read" | "failureCause">;
  takeover(): Pick<LimitTakeover, "takeoverAtStart" | "heldAtStart" | "noteRuntimeEvent">;
}

/** A room turn may walk several backups after a usage limit, so a later allowance still in quota is reached. */
const MAX_BACKUP_HOPS = 8;

export function createRoomLimitTakeover(deps: RoomLimitTakeoverDeps) {
  const selections = new Map<string, ModelSelection>();
  const resending = new Set<string>();
  const hops = new Map<string, number>();

  return {
    atStart: (member: Member, approvalMode: ApprovalMode) =>
      deps.takeover().takeoverAtStart({ id: member.id, name: member.name, approvalMode }, member.modelSelection, member.fallback ?? []),
    dispatched(threadId: string, selection: ModelSelection): void {
      selections.set(threadId, selection);
    },
    selectionOf: (threadId: string): ModelSelection | undefined => selections.get(threadId),
    noteEvent(speakerId: string, event: RuntimeEvent): void {
      deps.takeover().noteRuntimeEvent(speakerId, selections.get(event.threadId), event);
    },
    /** Runs `again` once when this member's turn ended refused at a usage limit or a sign-out before it said or did
     * anything, and a backup now takes its next turn: a turn that ran anything would run it twice. */
    async resendOnce<T>(threadId: string, member: Member, approvalMode: ApprovalMode, ended: TurnEnded | undefined, since: number,
      again: () => Promise<T>): Promise<T | undefined> {
      const key = `${threadId}\u0000${member.id}`;
      if (!ended || ended.ok) return undefined;
      const taken = hops.get(key) ?? 0;
      if (taken >= MAX_BACKUP_HOPS) return undefined;
      const said = deps.turnStops.failureCause(ended);
      if (!turnLimitScope(ended, deps.turnStops.read(threadId, ended.turnId)?.flags, said)) return undefined;
      if (!nothingRan(deps.store.activePath(threadId), since, ended.turnId, said)) return undefined;
      if (!deps.takeover().heldAtStart({ id: member.id, name: member.name, approvalMode }, member.modelSelection, false, member.fallback ?? [])) return undefined;
      if (resending.has(key)) {
        const current = selections.get(threadId);
        const next = deps.takeover().takeoverAtStart({ id: member.id, name: member.name, approvalMode }, member.modelSelection, member.fallback ?? []);
        if (!current || !next || (next.to.instanceId === current.instanceId && next.to.model === current.model)) return undefined;
        hops.set(key, taken + 1);
        return again();
      }
      hops.set(key, taken + 1);
      resending.add(key);
      try {
        return await again();
      } finally {
        resending.delete(key);
        hops.delete(key);
      }
    },
  };
}

export type RoomLimitTakeover = ReturnType<typeof createRoomLimitTakeover>;
