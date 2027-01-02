import type { Coordinator } from "../coordinator.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";
import { guardedRequestPath, requestNeedsInput } from "../guarded-requests.ts";
import { slimMessage } from "./message-pages.ts";

export type ReportAnchor = Readonly<{ nodeId: string; messageId: string }>;
type RequestTurn = { messageId?: string; turnId: string | null; stopped?: boolean; reportAnchor?: ReportAnchor };

export function ownsBusyReply(owner: Pick<RequestTurn, "messageId" | "reportAnchor" | "stopped"> | undefined, source: string, busy: () => boolean): boolean {
  return !!owner && !owner.stopped && (owner.reportAnchor?.messageId ?? owner.messageId) === source && busy();
}

export function pendingDirectReply(
  threadId: string, source: string | undefined, coordinator: Pick<Coordinator, "active">,
  owner: Parameters<typeof ownsBusyReply>[0], getBot: () => { id: string } | null | undefined,
  busy: (botId: string, threadId: string) => boolean,
): boolean {
  // A resumed root may finish before checkpointing and the final idle notification.
  if (source && ownsBusyReply(owner, source, () => {
    const bot = getBot();
    return !!bot && busy(bot.id, threadId);
  })) return true;
  return coordinator.active().some(node => {
    if (node.parentId || node.groupId || node.threadId !== threadId) return false;
    if (source !== undefined && node.sourceMessageId !== source) return false;
    return node.status === "waiting" || node.status === "resume" || node.status === "queued" ||
      (source !== undefined && node.status === "running");
  });
}

export function resumedReportAnchor(activePath: Message[], nodeId: string, messageId: string): ReportAnchor | undefined {
  return activePath.some(line => line.id === messageId && line.role === "user" && !line.peopleOnly && !line.requestCancelled)
    ? { nodeId, messageId } : undefined;
}

export function buildGuardedRequestSnapshot(
  transcript: Message[], activeLeafId: string | null, sendId: string, current: () => {
    owner?: RequestTurn & { generation: string }; busy: boolean;
  }, pending: () => boolean,
) {
  const messages = guardedRequestPath(transcript, activeLeafId, sendId);
  const { owner, busy } = current();
  const messageId = messages[0].id;
  const waiting = messages.some(requestNeedsInput) || pending();
  const latestTerminal = messages.findLast(message => message.role === "bot" && message.kind === "text" && message.turnTerminal);
  const latestTurn = messages.findLast(message => message.turnId);
  const latestOutcome = messages.findLast(message => message.turnSucceeded !== undefined);
  // A restart keeps proven annotations, not an execution lease: unproven output or another live owner always requires the workspace.
  const untracked = messages[0].requestCancelled || (owner && (owner.messageId !== messageId || owner.stopped)) ||
    (busy && !owner) || messages.slice(1).some(message =>
      (message.turnId || (message.role === "bot" && message.kind === "text")) && message.requestMessageId !== messageId) ||
    (!busy && !waiting && (messages[0].requestPending !== false || !latestTerminal?.turnSucceeded || latestTurn?.turnId !== latestTerminal.turnId ||
      latestOutcome?.turnSucceeded !== true || (owner && owner.turnId !== latestTerminal.turnId)));
  const snapshot = {
    messageId, activeLeafId,
    phase: untracked ? "untracked" : waiting ? "waiting" : busy ? "working" : "settled",
    activeTurnId: busy ? owner?.turnId ?? null : null,
    executionId: owner?.generation ?? null,
    messages: messages.map(slimMessage),
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 1024 * 1024) {
    throw Object.assign(new Error("Open this request in the workspace; its transcript exceeds the response limit"), { status: 413 });
  }
  return snapshot;
}

/** A durable completion fence, not a replay queue: an earlier handoff must not become a final after a crash. */
export function trackedRequestCompletion(
  activePath: Message[], incoming: ReadonlySet<string>, owner: RequestTurn, root?: { id: string; status: string; sourceMessageId?: string },
) {
  const { reportAnchor } = owner;
  const receiptId = reportAnchor?.messageId ?? owner.messageId;
  if (!receiptId || (root && root.status !== "completed") ||
      (reportAnchor && (root?.id !== reportAnchor.nodeId || root.sourceMessageId !== receiptId))) return;
  const path = activePath.filter(message => !incoming.has(message.id));
  const lastUser = path.findLast(message => message.role === "user" && !message.peopleOnly);
  const original = root?.sourceMessageId === receiptId && lastUser?.id !== receiptId;
  const source = original ? path.find(message => message.id === receiptId && message.role === "user" && !message.peopleOnly) : lastUser;
  if (source?.id !== receiptId || source.requestCancelled || source.requestPending !== true) return;
  const messages = path.slice(path.indexOf(source) + 1).filter(message => !original || message.requestMessageId === source.id || message.turnId === owner.turnId);
  const terminal = messages.findLast(message => message.turnTerminal && message.role === "bot" && message.kind === "text");
  if (messages.some(requestNeedsInput) || terminal?.requestMessageId !== source.id || !terminal.turnSucceeded ||
      terminal.turnId !== owner.turnId || messages.findLast(message => message.turnId)?.turnId !== terminal.turnId ||
      messages.findLast(message => message.turnSucceeded !== undefined)?.turnSucceeded !== true) return;
  return { source, terminal, messages };
}
