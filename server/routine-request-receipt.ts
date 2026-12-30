// The receipt a routine change made through a chat card leaves, so the same card never applies twice
// (RoutineManager's create, update, remove and runNow).
import type { RoutineRequestOperation, RoutineRequestSnapshot } from "../shared/routine-request.ts";

export interface RoutineRequestReceipt {
  requestId: string;
  messageId: string;
  botId: string;
  threadId: string;
  action: RoutineRequestOperation["action"];
  fingerprintVersion: 1;
  fingerprint: string;
  groupSnapshot?: RoutineRequestSnapshot;
  groupRevision?: number;
  ownersBefore?: boolean;
  outsideEdit?: boolean;
  previousBotIds?: readonly string[];
  previousSourceThreadId?: string;
  restoredId?: string;
  restoredRevision?: number;
  resultId: string;
  appliedAt: number;
}

export interface RoutineRequestCommit {
  requestId: string;
  messageId: string;
  botId: string;
  threadId: string;
  action: RoutineRequestOperation["action"];
  fingerprintVersion: 1;
  fingerprint: string;
  groupSnapshot?: RoutineRequestSnapshot;
  groupRevision?: number;
  ownersBefore?: boolean;
  outsideEdit?: boolean;
  previousBotIds?: readonly string[];
  previousSourceThreadId?: string;
}

export type RoutineRequestCommitFor<Action extends RoutineRequestOperation["action"]> =
  Omit<RoutineRequestCommit, "action"> & { action: Action };

export type RoutineRequestOwner = Pick<RoutineRequestReceipt, "requestId" | "messageId" | "botId" | "threadId">;

export function routineRequestOwnerKey(owner: RoutineRequestOwner): string {
  return JSON.stringify([owner.requestId, owner.messageId, owner.botId, owner.threadId]);
}

export function receiptOwners(receipts: readonly RoutineRequestReceipt[]): RoutineRequestOwner[] {
  return receipts.map(({ requestId, messageId, botId, threadId }) => ({ requestId, messageId, botId, threadId }));
}

export function deletedGroupReceipt(receipts: readonly RoutineRequestReceipt[], requestId: string, owner: string): RoutineRequestReceipt {
  const receipt = receipts.find((item) => item.requestId === requestId);
  if (receipt?.action !== "delete" || receipt.previousBotIds?.[0] !== owner) {
    throw new Error("Missing deleted group receipt");
  }
  return receipt;
}

export function requestReceipt(rows: readonly RoutineRequestReceipt[], requestId: string): RoutineRequestReceipt | null {
  const receipt = rows.find(row => row.requestId === requestId);
  return receipt ? { ...receipt } : null;
}

export function restoredGroup<T extends { id: string; botId: string }>(
  routines: readonly T[], receipt: RoutineRequestReceipt | undefined, owner: string,
): T | undefined {
  if (!receipt?.restoredId) return;
  const restored = routines.find(item => item.id === receipt.restoredId && item.botId === owner);
  if (!restored) throw new Error("The restored schedule is no longer available");
  return restored;
}

export function recoverPendingReceipts(
  pending: RoutineRequestReceipt[], receipts: RoutineRequestReceipt[],
  routines: readonly { id: string; botId: string; updatedAt: number }[], unloaded: readonly { id: string }[],
  confirmed: (row: RoutineRequestReceipt) => boolean | "unresolved",
): void {
  for (const row of pending.splice(0)) {
    if (receipts.some(item => item.requestId === row.requestId)) continue;
    const result = confirmed(row);
    if (result === "unresolved") pending.push(row);
    if (result !== true) continue;
    const current = routines.find(item => item.id === row.resultId);
    if (row.action === "delete") {
      if (current || unloaded.some(item => item.id === row.resultId)) continue;
      if (row.restoredId && !routines.some(item => item.id === row.restoredId && item.botId === row.previousBotIds?.[0])) continue;
    } else if (!current || current.updatedAt !== (row.restoredRevision ?? row.groupRevision)) continue;
    receipts.push(row);
  }
}

export function groupUpdateReceipt(rows: readonly RoutineRequestReceipt[], requestId: string, id: string, revision: number) {
  const row = rows.find(candidate => candidate.requestId === requestId);
  return row?.previousBotIds && row.action === "update" && row.resultId === id &&
    row.restoredRevision === undefined && row.groupRevision === revision ? row : undefined;
}

export function reachableRoutineReceipts(receipts: readonly RoutineRequestReceipt[], reachable: readonly RoutineRequestOwner[]): RoutineRequestReceipt[] {
  const keys = new Set(reachable.map(routineRequestOwnerKey));
  // Workflow changes have no chat card. The workflow store retires their receipts.
  return receipts.filter(receipt => receipt.threadId === "workflow:merge" ||
    receipt.threadId === "workflow:model" || keys.has(routineRequestOwnerKey(receipt)));
}
