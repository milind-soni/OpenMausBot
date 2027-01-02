import type { TaskCheck } from "../harness/task-outcome.ts";
import type { TurnKind } from "../agents-turn.ts";
import type { RoutineRunTrigger } from "../routines.ts";
import type { ReportAnchor } from "./direct-request-result.ts";
import type { DirectLine } from "../direct-send.ts";
import type { InstanceConfigMap, ModelSelection } from "../contracts.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { type BackupReceipt, recoveredFailures, createQuotaSwitch, type QuotaRequest, type QuotaSwitchDeps } from "../quota-switch.ts";
import { supportsWorkspaceFiles } from "../workspace.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { resolveYourComputerAsk } from "../your-computer-consent.ts";

export type DirectRequestOwner = QuotaRequest & {
  generation: string; reportAnchor?: ReportAnchor; generations: Set<string>; autoEffort?: ModelSelection;
  automation?: RoutineRunTrigger; automationRunId?: string;
  personLine?: true; kind?: TurnKind; jsonOnly?: boolean; taskCheck?: TaskCheck;
  gmailDrafts?: Set<string>; checkBack?: { id: string; ownerLine: string };
};

export interface QuotaSwitchHostDeps extends Pick<QuotaSwitchDeps, "store" | "coordinator" | "turnStops" | "canRecoverOn" | "retarget" | "startupBackups" | "takeover" | "signedOutNotice"> {
  registry: Pick<ProviderRegistry, "instances" | "access">;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  providerConfigs(): InstanceConfigMap;
  policyModelRefusal(instance: { instanceId: string; driverKind: string }): string | undefined;
  checkedTaskModelSwitch(
    current: BotRecord, raw: unknown, updateBotDefault: boolean, resetApprovalToAsk: boolean, requireAvailableModel?: boolean,
  ): ReturnType<QuotaSwitchDeps["gate"]>;
  threadBusy(botId: string, threadId: string): boolean;
  directRequestOwners: { get(threadId: string): QuotaRequest | undefined };
  /** Other cards the harness raises and settles itself: true when it was one. */
  ownCards?(requestId: string, behavior: "allow" | "deny" | "answer", threadId: string): boolean;
  directDelivery(line: DirectLine): Promise<{ queued?: true; threadId: string }>;
}

export function quotaResend(directDelivery: QuotaSwitchHostDeps["directDelivery"]): QuotaSwitchDeps["resend"] {
  return async (botId, threadId, message, replyTo, spoken, attemptedRecoveryModels, recoveryLimits) => {
    let onDispatch!: (accepted: boolean) => void;
    const dispatched = new Promise<boolean>(resolve => { onDispatch = resolve; });
    const receipt = await directDelivery({
      botId, threadId, text: message.text ?? "", replyTo, sender: message.sender,
      ...spoken, ...(attemptedRecoveryModels ? { userMessage: message, attemptedRecoveryModels, recoveryLimits } : {}), dataContext: message.dataContext, telegramReplyContext: message.telegramReplyContext, onDispatch,
      // The person had seen nothing newer when they wrote it.
      typedAt: message.typedAt ?? message.at,
      ...(message.wordsFrom !== undefined ? { app: { wordsFrom: message.wordsFrom } } : {}),
    });
    if (receipt.queued) onDispatch(true);
    return { dispatched, queued: receipt.queued };
  };
}

export function createQuotaSwitchHost(deps: QuotaSwitchHostDeps) {
  const {
    store, coordinator, registry, turnStops, hostedModels, providerConfigs, policyModelRefusal,
    checkedTaskModelSwitch, threadBusy, directRequestOwners, directDelivery, takeover,
  } = deps;

  const quotaSwitch = createQuotaSwitch({
    store, coordinator, registry, turnStops, takeover, configs: providerConfigs, canRecoverOn: deps.canRecoverOn, retarget: deps.retarget, startupBackups: deps.startupBackups,
    access: instanceId => providerConfigs()[instanceId]?.access ?? registry.access(instanceId),
    refusal: policyModelRefusal,
    gate: (thread, selection) => checkedTaskModelSwitch(thread, selection, false, false, true),
    reset: (from, to) => hostedModels?.resetTask(from, to),
    busy: threadBusy,
    request: threadId => directRequestOwners.get(threadId),
    resend: quotaResend(directDelivery),
    signedOutNotice: deps.signedOutNotice,
  });

  /** Settles a card the harness raised itself (a use-your-computer ask or a quota-switch offer); undefined for any other card. */
  async function harnessCardOutcome(threadId: string, requestId: string, behavior: "allow" | "deny" | "answer", message: unknown): Promise<string | undefined> {
    if (!store.messagesFor(threadId).some(candidate => candidate.card?.requestId === requestId)) return undefined;
    if (resolveYourComputerAsk(requestId, behavior) || deps.ownCards?.(requestId, behavior, threadId)) return behavior === "allow" ? "allowed-once" : "rejected";
    return await quotaSwitch.answer(threadId, requestId, behavior, message) ?? undefined;
  }

  return { quotaSwitch, harnessCardOutcome };
}

export function recoveryTarget(
  store: Store, registry: Pick<ProviderRegistry, "get">,
  modelGivesWay: (candidate: ModelSelection, fallback: ModelSelection) => unknown,
): NonNullable<QuotaSwitchDeps["canRecoverOn"]> {
  return (botId, threadId, candidate) => {
    const profile = store.bot(botId);
    const cwd = store.taskByThread(botId, threadId)?.cwd;
    const target = registry.get(candidate.instanceId);
    const source = store.projectBotForTask(botId, threadId);
    const current = source && registry.get(source.modelSelection.instanceId);
    const folderReady = cwd || (current && target && !supportsWorkspaceFiles(current.driverKind) && !supportsWorkspaceFiles(target.driverKind));
    return Boolean(profile && folderReady && !modelGivesWay(candidate, profile.modelSelection));
  };
}

export function requestRecovery(
  previous: Pick<QuotaRequest, "messageId" | "recoveringRowIds" | "failureRowId"> | undefined,
  messageId: string | undefined,
  options?: Pick<QuotaRequest, "attemptedRecoveryModels" | "recoveryLimits">,
) {
  const { attemptedRecoveryModels, recoveryLimits } = options ?? {};
  const recoveringRowIds = attemptedRecoveryModels?.length && messageId && previous?.messageId === messageId
    ? new Set(previous.recoveringRowIds) : undefined;
  if (previous?.failureRowId) recoveringRowIds?.add(previous.failureRowId);
  return { messageId, attemptedRecoveryModels, recoveryLimits, recoveringRowIds: recoveringRowIds?.size ? recoveringRowIds : undefined };
}

export function recordFailure(owner: QuotaRequest | undefined, replayed: boolean, turnId: string | undefined, row: Message) {
  if (!replayed && owner?.turnId && owner.turnId === turnId && row.requestMessageId === owner.messageId) owner.failureRowId = row.id;
}

export function settleRecovery(store: Store, threadId: string, owner: QuotaRequest, reply: Message) {
  for (const row of recoveredFailures(owner, reply, store.activePath(threadId))) {
    if (row.tool) store.patchMessage(threadId, row.id, { tool: { ...row.tool, terminal: false } });
  }
}

export function settleAfterRecovery(recovery: Promise<BackupReceipt | null> | undefined, isCurrent: () => boolean, settle: () => void) {
  if (!recovery) return settle();
  void recovery.then(sent => {
    if (!sent && isCurrent()) settle();
  });
}
