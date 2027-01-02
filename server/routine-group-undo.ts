import type { RoutineRequestSnapshot, RoutineRequestCardData } from "../shared/routine-request.ts";
import type { Routine, RoutineManager } from "./routines.ts";
import type { RoutineRequestStore } from "./routine-requests.ts";
import { redactSecretsInText } from "./redact.ts";
import { requestSchedule } from "./routine-request-restore.ts";
import { parseGroupProposal } from "./routine-group-proposal.ts";
import { storedSnapshotSchema } from "./routine-request-schemas.ts";
import { routineRequestFingerprint } from "./routine-request-fingerprint.ts";

export function routineSnapshot(routine: Routine, enabledOnly = false, deleting = false): RoutineRequestSnapshot | undefined {
  const name = redactSecretsInText(routine.name), instructions = redactSecretsInText(routine.prompt);
  if (!enabledOnly && (routine.attachments?.length || routine.script || name !== routine.name || instructions !== routine.prompt || (deleting && redactSecretsInText(routine.pushLine ?? "") !== (routine.pushLine ?? "")))) return undefined;
  const snapshot: RoutineRequestSnapshot = {
    name: enabledOnly ? name.slice(0, 80) : name,
    instructions: enabledOnly ? instructions.slice(0, 20_000) : instructions,
    schedule: enabledOnly && routine.schedule.type === "once" ? { type: "once", at: Math.max(0, Math.trunc(routine.schedule.at)) } : requestSchedule(routine.schedule),
    runOn: routine.runOn,
    durationMinutes: routine.durationMinutes,
    ...(enabledOnly || routine.timeoutMinutes === undefined ? {} : { timeoutMinutes: routine.timeoutMinutes }),
    ...(enabledOnly || routine.maxAiRunsPerDay === undefined ? {} : { maxAiRunsPerDay: routine.maxAiRunsPerDay }),
    ...(!enabledOnly && routine.continuity ? { continuity: true } : {}), ...(!enabledOnly && routine.sameConversation ? { sameConversation: true } : {}),
    ...(!enabledOnly && routine.overlap === "queue" ? { overlap: "queue" as const } : {}),
    ...(!enabledOnly && routine.runOnStartup ? { runOnStartup: true } : {}), ...(deleting && routine.pushLine ? { pushLine: routine.pushLine } : {}),
    enabled: routine.enabled,
    ...(!enabledOnly && routine.target === "room-goal" ? { target: "room-goal" as const } : {}),
    ...(!enabledOnly && routine.groupId ? { groupId: routine.groupId } : {}),
    ...(!enabledOnly && routine.resultsThreadId ? { resultsThreadId: routine.resultsThreadId } : {}),
  };
  return storedSnapshotSchema.safeParse(snapshot).success ? snapshot : undefined;
}

export function groupCreateUndo({ operation }: RoutineRequestCardData, appliedAt: number) {
  if (operation.action !== "create" || !operation.botIds) return;
  return { name: redactSecretsInText(operation.routine.name), schedule: operation.routine.schedule, appliedUpdatedAt: appliedAt };
}

export function reconcileGroupCards(store: RoutineRequestStore, routines: RoutineManager): void {
  const recoveryOwners = routines.routineRequestReceiptOwners();
  if (recoveryOwners.length > 0) {
    const recoveryThreads = [...new Set(recoveryOwners.map((owner) => owner.threadId))];
    routines.reconcileRoutineRequestReceipts(
      recoveryThreads.flatMap((threadId) =>
        store.messagesFor(threadId).flatMap((message) => {
          const request = message.card?.routineRequest;
          const receipt = request && routines.routineRequestReceipt(request.requestId);
          const interruptedCreate = receipt?.action === "create" && !message.card?.autoApplied &&
            message.card?.answered !== "deny" && request && "privateMembers" in request;
          const keepsUndo = message.card?.dismissed && !message.card.undone &&
            (request?.undo?.groupBefore || receipt?.groupSnapshot || interruptedCreate);
          return request && (keepsUndo || (!message.card?.answered && !message.card?.dismissed))
            ? [{ requestId: request.requestId, messageId: message.id, botId: request.botId, threadId: request.threadId }]
            : [];
        }),
      ),
    );
  }
}

export function recoverGroupCards(store: RoutineRequestStore, routines: RoutineManager): void {
  routines.recoverPendingGroups(row => {
    const card = store.messagesFor(row.threadId).find(message => message.id === row.messageId)?.card;
    if (!card?.dismissed || card.answered !== "allow" || card.undone || card.requestId !== row.requestId) return false;
    const payload = parseGroupProposal(routines.proposalStorageFile, card.routineRequest).data;
    if (!payload && card.routineRequest && "privateMembers" in card.routineRequest) return "unresolved";
    if (!payload || (card.autoApplied ? !payload.undo?.groupBefore : payload.undo || row.restoredId)) return false;
    return payload.requestId === row.requestId && payload.botId === row.botId &&
      payload.threadId === row.threadId && payload.appliedAt === row.appliedAt && payload.resultId === row.resultId &&
      (payload.operation.action === "delete" || payload.operation.action === "update") &&
      payload.operation.action === row.action && payload.operation.routineId === row.resultId &&
      routineRequestFingerprint(payload, row.messageId) === row.fingerprint;
  });
  for (const { requestId, threadId, messageId, botId } of routines.routineRequestReceiptOwners()) {
    const receipt = routines.routineRequestReceipt(requestId);
    if (!receipt || (receipt.action !== "create" && !receipt.previousBotIds)) continue;
    const card = store.messagesFor(threadId).find(message => message.id === messageId)?.card;
    if (!card?.dismissed || card.autoApplied || card.undone || card.answered === "deny" || card.requestId !== requestId) continue;
    const payload = parseGroupProposal(routines.proposalStorageFile, card.routineRequest).data;
    if (!payload || payload.botId !== botId || payload.threadId !== threadId || payload.requestId !== requestId ||
        payload.operation.action !== receipt.action || routineRequestFingerprint(payload, messageId) !== receipt.fingerprint) continue;
    const created = groupCreateUndo(payload, receipt.appliedAt);
    const before = storedSnapshotSchema.safeParse(receipt.groupSnapshot).data;
    const undo = created ?? (before && (payload.operation.action === "delete" || payload.operation.action === "update") &&
      payload.operation.routineId === receipt.resultId
      ? { name: before.name, groupBefore: true as const, appliedUpdatedAt: receipt.groupRevision } : undefined);
    if (!undo) continue;
    try {
      const saved = store.patchMessage(threadId, messageId, {
        card: { ...card, answered: "allow", held: undefined, autoApplied: true,
          routineRequest: { ...(card.routineRequest ?? payload), resultId: receipt.resultId, appliedAt: receipt.appliedAt, undo } },
      });
      if (saved) {
        if (created) routines.forgetRoutineRequestReceipt(receipt);
        continue;
      }
    } catch {
      console.error("Could not recover a group automation card. Its scheduler receipt was retained.");
      continue;
    }
    console.error("Group automation card unavailable. Its scheduler receipt was retained.");
  }
}
