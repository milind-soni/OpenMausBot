import { handedAssignment } from "./routes/waits.ts";

type LocalActionRoute = {
  botId: string;
  threadId: string;
  generation: string;
  roomHandoffId?: string;
  coordinatedHandoffId?: string;
};

export type LocalActionTurnSource = {
  activeGeneration(threadId: string): string | undefined;
  providerTurn(threadId: string, generation: string): string | undefined;
  nativeTurnIsRunning(providerTurnId: string): boolean;
  child: Parameters<typeof handedAssignment>[1];
};

export type LocalActionTurn = {
  bot_id: string;
  thread_id: string;
  generation: string;
  provider_turn_id: string;
  native_handoff_id: string | null;
};

export type LocalActionBinding =
  | { kind: "bound"; turn: LocalActionTurn }
  | { kind: "refused"; reason: "inactive_turn" | "provider_turn_unbound" | "handoff_conflict" | "handoff_unbound" };

export function bindLocalActionTurn({
  botId, threadId, generation, roomHandoffId, coordinatedHandoffId: settledNodeId,
}: LocalActionRoute, source: LocalActionTurnSource): LocalActionBinding {
  if (source.activeGeneration(threadId) !== generation) return { kind: "refused", reason: "inactive_turn" };
  const providerTurnId = source.providerTurn(threadId, generation);
  if (providerTurnId === undefined || !source.nativeTurnIsRunning(providerTurnId)) {
    return { kind: "refused", reason: "provider_turn_unbound" };
  }
  const coordinatedHandoffId = settledNodeId === generation ? undefined : settledNodeId;
  if (roomHandoffId !== undefined && coordinatedHandoffId !== undefined && roomHandoffId !== coordinatedHandoffId) {
    return { kind: "refused", reason: "handoff_conflict" };
  }
  const handoffId = roomHandoffId ?? coordinatedHandoffId;
  if (handoffId !== undefined && handedAssignment(handoffId, source.child) !== handoffId) {
    return { kind: "refused", reason: "handoff_unbound" };
  }
  return {
    kind: "bound",
    turn: {
      bot_id: botId, thread_id: threadId, generation,
      provider_turn_id: providerTurnId, native_handoff_id: handoffId ?? null,
    },
  };
}
