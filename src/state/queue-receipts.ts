// Queued-message chips and their receipts: a queued send shows as a chip until
// its message lands, and a consumed id keeps a slower POST from adding it back.
import type { AppState, Message } from "./store";

const MAX_CONSUMED_QUEUE_IDS = 64;

export function rememberConsumedQueueId(
  consumed: AppState["consumedQueueIds"],
  queueId: string,
): AppState["consumedQueueIds"] {
  const { [queueId]: _older, ...previous } = consumed;
  const next = { ...previous, [queueId]: true as const };
  const overflow = Object.keys(next).length - MAX_CONSUMED_QUEUE_IDS;
  if (overflow > 0) {
    for (const id of Object.keys(next).slice(0, overflow)) delete next[id];
  }
  return next;
}

interface QueueReceiptSnapshot {
  messages?: Message[];
}

/** Leaves a tombstone so a slower POST continuation cannot add a drained chip back. */
export function reconcileSnapshotQueues(
  state: AppState,
  conversations: QueueReceiptSnapshot[],
): AppState {
  const landed: Array<{ queueId: string; at: number }> = [];
  for (const conversation of conversations) {
    for (const message of conversation.messages ?? []) {
      if (message.queueId) landed.push({ queueId: message.queueId, at: message.at });
    }
  }
  if (landed.length === 0) return state;

  const landedIds = new Set(landed.map((entry) => entry.queueId));
  const pendingQueued: AppState["pendingQueued"] = {};
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    const waiting = entries.filter((entry) => !landedIds.has(entry.queueId));
    if (waiting.length > 0) pendingQueued[threadId] = waiting;
  }

  let consumedQueueIds: AppState["consumedQueueIds"] = {};
  landed.sort((left, right) => left.at - right.at);
  for (const entry of landed) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
  }
  // Live receipts are newer than any loaded history; never evict them for a late POST.
  for (const queueId of Object.keys(state.consumedQueueIds)) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, queueId);
  }
  return { ...state, pendingQueued, consumedQueueIds };
}

export function clearSteerBlocked<T extends { steerBlocked?: true }>(entries: readonly T[]): T[] {
  return entries.map((entry) => {
    if (!entry.steerBlocked) return entry as T;
    const { steerBlocked: _cleared, ...rest } = entry;
    return rest as T;
  });
}

export function markPendingQueuedBlocked(
  state: AppState,
  threadId: string,
  queueId: string,
  expectedQueueIds?: readonly string[],
): AppState {
  const prev = state.pendingQueued[threadId] ?? [];
  if (expectedQueueIds && (prev.length !== expectedQueueIds.length || prev.some((entry, idx) => entry.queueId !== expectedQueueIds[idx]))) {
    return state;
  }
  if (!prev.some((entry) => entry.queueId === queueId && !entry.steerBlocked)) return state;
  return {
    ...state,
    pendingQueued: {
      ...state.pendingQueued,
      [threadId]: prev.map((entry) => (entry.queueId === queueId ? { ...entry, steerBlocked: true as const } : entry)),
    },
  };
}

export function replaceBotQueues(state: AppState, queues: AppState["pendingQueued"]): AppState {
  const groupThreads = new Set(state.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]));
  const liveIds = new Set(Object.values(queues).flatMap((entries) => entries.map((entry) => entry.queueId)));
  const pendingQueued = { ...queues };
  let consumedQueueIds = state.consumedQueueIds;
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    if (groupThreads.has(threadId)) pendingQueued[threadId] = entries;
    else {
      const incoming = pendingQueued[threadId];
      if (
        incoming &&
        incoming.length === entries.length &&
        entries.every((entry, idx) => entry.queueId === incoming[idx]?.queueId) &&
        entries.some((entry) => entry.steerBlocked)
      ) {
        pendingQueued[threadId] = incoming.map((entry, idx) =>
          entries[idx]?.steerBlocked ? { ...entry, steerBlocked: true as const } : entry,
        );
      }
      for (const entry of entries) {
        if (!liveIds.has(entry.queueId)) consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
      }
    }
  }
  return { ...state, pendingQueued, consumedQueueIds };
}
