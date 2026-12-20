import { resolveYourComputerAsk, yourComputerAskMessage } from "./your-computer-consent.ts";
import type { RequestOutcome } from "./contracts.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { OptionCardData } from "../shared/wire.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type RequestCardContext = Pick<OptionCardData, "commandAllowlist" | "allowKey" | "allowTurn" | "held" | "heldCode"> & {
  permission: boolean;
  guestDriven: boolean;
};

export function runtimeRequestCardFields(event: RequestOpened, context: RequestCardContext): Omit<OptionCardData, "title"> {
  const { permission, guestDriven } = context;
  const questions = event.questions?.length ? event.questions : undefined;
  return {
    subtitle: event.summary,
    ...(event.summaryCode ? {
      summaryCode: event.summaryCode,
      ...(event.summaryParams ? { summaryParams: event.summaryParams } : {}),
    } : {}),
    options: event.choices?.length ? event.choices : permission ? ["Allow", "Deny"] : [],
    requestId: event.requestId,
    requestType: permission ? "permission" : "question",
    tool: permission ? event.tool : undefined,
    questionRequest: questions
      ? { version: 1, questions, ...(event.origin === "output" ? { origin: "output" as const } : {}), ...(event.declinable ? { declinable: true as const } : {}) }
      : undefined,
    commandAllowlist: context.commandAllowlist,
    allowKey: context.allowKey,
    // A guest's turn cannot leave a session or turn grant behind.
    allowSession: permission && event.allowSession && !event.requiresExplicitApproval && !guestDriven ? true : undefined,
    allowTurn: permission && context.allowTurn && !event.requiresExplicitApproval && !guestDriven ? true : undefined,
    held: context.held,
    heldCode: context.heldCode,
    approvalScope: event.approvalScope,
  };
}

export function liveDenialMessage(
  thread: readonly Message[], liveId: string | undefined, requestId: string, messageId: string, behavior: string,
): Message | undefined {
  if (behavior !== "deny" || !liveId || liveId !== messageId) return;
  const message = thread.find((m) => m.id === liveId);
  const card = message?.card;
  return card?.requestType === "permission"
    && card.requestId === requestId && !card.answered && !card.dismissed && !card.expired && !card.stopped
    && !card.accessRequest && !card.skillRequest && !card.skillBatch && !card.questionRequest && !card.routineRequest
    && !card.profileRequest && !card.modelRequest && !card.teamSetupRequest && !card.mcpRequest && !card.waitRequest
    && !card.webhookRequest && !card.appTriggerRequest && !card.appSettingRequest && !card.teamMemoryRequest
    && !card.outboundRequest && !card.outsideWrite && !card.computerAsk && !card.quotaSwitch ? message : undefined;
}

export interface RequestAnswers {
  liveRequestMessage(threadId: string, requestId: string): string | undefined;
  answerRequest(
    threadId: string, instanceId: string, requestId: string, behavior: "allow" | "deny" | "answer", message?: string,
    decidedFor?: { id: string; name: string }, always?: boolean, rememberCommand?: boolean, allowTurn?: boolean, notificationMessageId?: string,
  ): Promise<RequestOutcome>;
}

export async function denyNotification(
  deps: RequestAnswers & { store: Pick<Store, "messagesFor" | "bot" | "botByThread">; botForThread(botId: string, threadId: string): BotRecord | null },
  threadId: string, requestId: string, behavior: string, messageId: string,
): Promise<RequestOutcome> {
  const consentId = yourComputerAskMessage(threadId, requestId);
  const liveId = consentId ?? deps.liveRequestMessage(threadId, requestId);
  const message = liveDenialMessage(deps.store.messagesFor(threadId), liveId, requestId, messageId, behavior);
  if (!message) return "unavailable";
  if (consentId) return message.card?.yourComputer && resolveYourComputerAsk(requestId, "deny") ? "rejected" : "unavailable";
  if (message.card?.yourComputer) return "unavailable";
  const owner = message.from ? deps.store.bot(message.from.botId) : deps.store.botByThread(threadId);
  const instanceId = owner ? deps.botForThread(owner.id, threadId)?.modelSelection.instanceId : undefined;
  return deps.answerRequest(threadId, instanceId ?? "", requestId, "deny", "Denied by the user.",
    owner ? { id: owner.id, name: owner.name } : undefined, false, false, false, messageId);
}

/**
 * One response at a time for each open request. An engine can drop its pending entry before the provider takes the
 * decision, so a second response (a banner Deny while the in-chat answer is on its way) would see "unavailable" and
 * dismiss a card that the first response still owns. The second response gets "unavailable" and changes nothing.
 */
export function oneAnswerPerRequest(): (threadId: string, requestId: string, answer: () => Promise<RequestOutcome>) => Promise<RequestOutcome> {
  const inFlight = new Set<string>();
  return async (threadId, requestId, answer) => {
    const key = JSON.stringify([threadId, requestId]);
    if (inFlight.has(key)) return "unavailable";
    inFlight.add(key);
    try { return await answer(); } finally { inFlight.delete(key); }
  };
}
