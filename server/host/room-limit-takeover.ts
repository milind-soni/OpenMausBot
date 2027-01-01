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

const MAX_ROOM_LIMIT_RESENDS = 6;
const selectionKey = (selection: ModelSelection) => `${selection.instanceId}\u0000${selection.model}`;

export function createRoomLimitTakeover(deps: RoomLimitTakeoverDeps) {
  const selections = new Map<string, ModelSelection>();
  const resending = new Map<string, Set<string>>();
  const backupReady = (member: Member, approvalMode: ApprovalMode): boolean =>
    deps.takeover().heldAtStart({ id: member.id, name: member.name, approvalMode }, member.modelSelection, false, member.fallback ?? []) !== null;

  return {
    /** A limit or a sign-out holds this member's own AI, and one of its backups takes its next turn. */
    backupReady,
    atStart: (member: Member, approvalMode: ApprovalMode) =>
      deps.takeover().takeoverAtStart({ id: member.id, name: member.name, approvalMode }, member.modelSelection, member.fallback ?? []),
    dispatched(threadId: string, selection: ModelSelection): void {
      selections.set(threadId, selection);
    },
    selectionOf: (threadId: string): ModelSelection | undefined => selections.get(threadId),
    noteEvent(speakerId: string, event: RuntimeEvent): void {
      deps.takeover().noteRuntimeEvent(speakerId, selections.get(event.threadId), event);
    },
    /** Runs `again` when this member's turn ended refused at a usage limit or a sign-out before it said or did
     * anything, and an untried backup now takes its next turn: a turn that ran anything would run it twice, and a
     * selection already refused in this chain is never retried. */
    async resendOnce<T>(threadId: string, member: Member, approvalMode: ApprovalMode, ended: TurnEnded | undefined, since: number,
      again: () => Promise<T>): Promise<T | undefined> {
      const key = `${threadId}\u0000${member.id}`;
      if (!ended || ended.ok) return undefined;
      const failed = selectionKey(selections.get(threadId) ?? member.modelSelection);
      const tried = resending.get(key);
      if (tried && (tried.has(failed) || tried.size >= MAX_ROOM_LIMIT_RESENDS)) return undefined;
      const said = deps.turnStops.failureCause(ended);
      if (!turnLimitScope(ended, deps.turnStops.read(threadId, ended.turnId)?.flags, said)) return undefined;
      if (!nothingRan(deps.store.activePath(threadId), since, ended.turnId, said)) return undefined;
      if (!backupReady(member, approvalMode)) return undefined;
      const chain = tried ?? new Set<string>();
      const outer = tried === undefined;
      if (outer) resending.set(key, chain);
      chain.add(failed);
      try {
        return await again();
      } finally {
        if (outer) resending.delete(key);
      }
    },
  };
}
