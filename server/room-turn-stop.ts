// One bot's room turns stop together: each room thread's approvals close once that thread's own interrupt settles, so an
// engine that never answers keeps only its own thread waiting.

export interface RoomTurnStopDeps {
  cancelGroupTurnOperations(groupId: string, threadId: string): void;
  revokeInternalCapabilitiesForThread(threadId: string): void;
  interruptTurn(threadId: string): Promise<unknown> | undefined;
  closeOpenApprovals(threadId: string): void;
}

/** Cancels and revokes every turn before any interrupt is sent; resolves with each interrupt's outcome. */
export function stopRoomTurns(
  turns: readonly { group: { id: string }; threadId: string }[],
  deps: RoomTurnStopDeps,
): Promise<PromiseSettledResult<unknown>[]> {
  for (const turn of turns) {
    deps.cancelGroupTurnOperations(turn.group.id, turn.threadId);
    deps.revokeInternalCapabilitiesForThread(turn.threadId);
  }
  return Promise.allSettled(turns.map(async (turn) => {
    try {
      await deps.interruptTurn(turn.threadId);
    } finally {
      deps.closeOpenApprovals(turn.threadId);
    }
  }));
}
