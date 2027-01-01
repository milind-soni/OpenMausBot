// A busy send must land as a transcript row or a queued chip. Anything else is a drop.

export type DirectSendReceipt =
  | { kind: "message"; threadId: string; message: unknown }
  | { kind: "queued"; threadId: string; queueId: string; reason?: "capacity" | "group-turn"; blockedBy?: "images"; modification?: true }
  | { kind: "missing" };

export function readDirectSendReceipt(body: unknown): DirectSendReceipt {
  if (!body || typeof body !== "object") return { kind: "missing" };
  const receipt = body as {
    message?: unknown;
    queued?: unknown;
    threadId?: unknown;
    queueId?: unknown;
    reason?: unknown;
    blockedBy?: unknown;
    modification?: unknown;
  };
  if (receipt.message && typeof receipt.threadId === "string") {
    return { kind: "message", threadId: receipt.threadId, message: receipt.message };
  }
  if (receipt.queued === true && typeof receipt.threadId === "string" && typeof receipt.queueId === "string") {
    return {
      kind: "queued",
      threadId: receipt.threadId,
      queueId: receipt.queueId,
      ...(receipt.reason === "capacity" || receipt.reason === "group-turn" ? { reason: receipt.reason } : {}),
      ...(receipt.blockedBy === "images" ? { blockedBy: "images" as const } : {}),
      ...(receipt.modification === true ? { modification: true as const } : {}),
    };
  }
  return { kind: "missing" };
}

export type SteerQueuedReceipt =
  | { kind: "steered"; threadId: string; messages: unknown[]; queueIds: string[] }
  | { kind: "queued"; threadId: string; blockedBy?: string }
  | { kind: "missing" };

type Notice = { type: "notice"; notice: { kind: "steer-images" | "note"; botName: null; text?: string; threadId: string } };
type Dispatch = (action: { type: string; threadId?: string; message?: unknown; sendId?: string; queueId?: string; text?: string; reason?: string; modification?: true }) => void;

export function applyDirectSendReceipt(input: {
  body: unknown; sendId: string; text: string; followUp?: string; held: string;
  arrived: () => boolean; dispatch: Dispatch; notice: (action: Notice) => void; missing: () => void;
}): void {
  const receipt = readDirectSendReceipt(input.body);
  if (receipt.kind === "message") {
    input.dispatch({ type: "messageAdded", threadId: receipt.threadId, message: receipt.message });
    input.dispatch({ type: "forkPanelMessage", threadId: receipt.threadId, message: receipt.message });
  } else if (receipt.kind === "queued") {
    input.dispatch({ type: "optimisticMessageRemoved", threadId: receipt.threadId, sendId: input.sendId });
    input.dispatch({ type: "pendingQueued", threadId: receipt.threadId, queueId: receipt.queueId, text: input.text, reason: receipt.reason, ...(receipt.modification ? { modification: true as const } : {}) });
    if (receipt.blockedBy === "images") input.notice({ type: "notice", notice: { kind: "steer-images", botName: null, threadId: receipt.threadId } });
    else if (input.followUp === "steer") input.notice({ type: "notice", notice: { kind: "note", botName: null, text: input.held, threadId: receipt.threadId } });
  } else if (!input.arrived()) input.missing();
}

export function applySteerQueuedReceipt(input: {
  body: unknown; held: string; dispatch: Dispatch; notice: (action: Notice) => void; missing: () => void;
}): void {
  const receipt = readSteerQueuedReceipt(input.body);
  if (receipt.kind === "steered") {
    for (const message of receipt.messages) input.dispatch({ type: "messageAdded", threadId: receipt.threadId, message });
    for (const queueId of receipt.queueIds) input.dispatch({ type: "consumePendingQueued", threadId: receipt.threadId, queueId });
  } else if (receipt.kind === "queued") {
    input.notice({ type: "notice", notice: receipt.blockedBy === "images"
      ? { kind: "steer-images", botName: null, threadId: receipt.threadId }
      : { kind: "note", botName: null, text: input.held, threadId: receipt.threadId } });
  } else input.missing();
}

export function readSteerQueuedReceipt(body: unknown): SteerQueuedReceipt {
  if (!body || typeof body !== "object") return { kind: "missing" };
  const receipt = body as {
    steered?: unknown;
    queued?: unknown;
    threadId?: unknown;
    messages?: unknown;
    queueIds?: unknown;
    blockedBy?: unknown;
  };
  if (receipt.steered === true && Array.isArray(receipt.messages) && typeof receipt.threadId === "string") {
    return {
      kind: "steered",
      threadId: receipt.threadId,
      messages: receipt.messages,
      queueIds: Array.isArray(receipt.queueIds) ? receipt.queueIds.filter((id): id is string => typeof id === "string") : [],
    };
  }
  if (receipt.queued === true && typeof receipt.threadId === "string") {
    return {
      kind: "queued",
      threadId: receipt.threadId,
      ...(typeof receipt.blockedBy === "string" ? { blockedBy: receipt.blockedBy } : {}),
    };
  }
  return { kind: "missing" };
}
