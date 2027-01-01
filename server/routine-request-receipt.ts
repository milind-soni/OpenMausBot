// The receipt a routine change made through a chat card leaves, so the same card never applies twice
// (RoutineManager's create, update, remove and runNow).
import type { RoutineRequestOperation } from "../shared/routine-request.ts";

export interface RoutineRequestReceipt {
  requestId: string;
  messageId: string;
  botId: string;
  threadId: string;
  action: RoutineRequestOperation["action"];
  fingerprintVersion: 1;
  fingerprint: string;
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
}

export type RoutineRequestCommitFor<Action extends RoutineRequestOperation["action"]> =
  Omit<RoutineRequestCommit, "action"> & { action: Action };

export type RoutineRequestOwner = Pick<RoutineRequestReceipt, "requestId" | "messageId" | "botId" | "threadId">;

export function routineRequestOwnerKey(owner: RoutineRequestOwner): string {
  return JSON.stringify([owner.requestId, owner.messageId, owner.botId, owner.threadId]);
}

export function reachableRoutineReceipts(receipts: readonly RoutineRequestReceipt[], reachable: readonly RoutineRequestOwner[]): RoutineRequestReceipt[] {
  const keys = new Set(reachable.map(routineRequestOwnerKey));
  // Workflow changes have no chat card. The workflow store retires their receipts.
  return receipts.filter(receipt => receipt.threadId === "workflow:merge" ||
    receipt.threadId === "workflow:model" || keys.has(routineRequestOwnerKey(receipt)));
}
