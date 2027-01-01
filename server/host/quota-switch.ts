import { debuglog } from "node:util";
import type { DirectLine } from "../direct-send.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { createQuotaSwitch, type QuotaRequest, type QuotaSwitchDeps } from "../quota-switch.ts";
import type { BotRecord } from "../store.ts";
import { resolveYourComputerAsk } from "../your-computer-consent.ts";

export interface QuotaSwitchHostDeps extends Pick<QuotaSwitchDeps, "store" | "coordinator" | "turnStops" | "takeover" | "signedOutNotice"> {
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
  return async (botId, threadId, message, replyTo, spoken) => {
    let onDispatch!: (accepted: boolean) => void;
    const dispatched = new Promise<boolean>(resolve => { onDispatch = resolve; });
    const receipt = await directDelivery({
      botId, threadId, text: message.text ?? "", replyTo, sender: message.sender,
      ...spoken, dataContext: message.dataContext, onDispatch,
      // The person had seen nothing newer when they wrote it.
      typedAt: message.typedAt ?? message.at,
      ...(message.wordsFrom !== undefined ? { app: { wordsFrom: message.wordsFrom } } : {}),
    });
    if (receipt.queued) return { queued: true };
    return { dispatched };
  };
}

export function createQuotaSwitchHost(deps: QuotaSwitchHostDeps) {
  const {
    store, coordinator, registry, turnStops, hostedModels, providerConfigs, policyModelRefusal,
    checkedTaskModelSwitch, threadBusy, directRequestOwners, directDelivery, takeover,
  } = deps;

  const quotaSwitch = createQuotaSwitch({
    store, coordinator, registry, turnStops, takeover,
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

export function incidentAfterBackup(threadId: string, switched: Promise<{ queued: boolean } | null>, fileIncident: () => void) {
  return async () => {
    if ((await switched)?.queued === false) {
      debuglog("omb-quota")("Chief incident skipped after backup dispatch for %s", threadId);
      return;
    }
    fileIncident();
  };
}
