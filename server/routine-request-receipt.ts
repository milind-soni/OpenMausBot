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
  previousBotIds?: readonly string[];
  previousSourceThreadId?: string;
  restoredId?: string;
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
