import { isPersistentQuestionCard } from "../shared/ask-question.ts";
import type { Store } from "./store.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { OptionCardData } from "../shared/wire.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type RequestCardContext = Pick<OptionCardData, "commandAllowlist" | "allowKey" | "held" | "heldCode"> & {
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
    // A guest's turn cannot leave a session grant behind.
    allowSession: permission && event.allowSession && !event.requiresExplicitApproval && !guestDriven ? true : undefined,
    held: context.held,
    heldCode: context.heldCode,
    approvalScope: event.approvalScope,
  };
}

export function matchesLiveDenial(
  card: OptionCardData | undefined, liveId: string | undefined, requestId: string, messageId: string, behavior: string,
): boolean {
  return behavior === "deny" && !!liveId && liveId === messageId && card?.requestType === "permission"
    && card.requestId === requestId && !card.answered && !card.dismissed && !card.expired && !card.stopped
    && !card.accessRequest && !card.skillRequest && !card.skillBatch && !card.questionRequest && !card.routineRequest
    && !card.profileRequest && !card.modelRequest && !card.teamSetupRequest && !card.mcpRequest && !card.waitRequest
    && !card.webhookRequest && !card.appTriggerRequest && !card.appSettingRequest && !card.teamMemoryRequest
    && !card.outboundRequest && !card.outsideWrite && !card.computerAsk && !card.quotaSwitch;
}

export function closeUnavailableRequest(
  store: Store, askMessageByRequest: Map<string, string>, threadId: string, requestId: string, notificationMessageId?: string,
) {
  const messageId = askMessageByRequest.get(`${threadId}:${requestId}`);
  if (notificationMessageId !== undefined && messageId !== notificationMessageId) return;
  const thread = store.messagesFor(threadId);
  const existing = messageId
    ? thread.find((m) => m.id === messageId)
    : thread.find((m) => m.card?.requestId === requestId);
  const persistentQuestion = isPersistentQuestionCard(existing?.card);
  if (existing?.card && !existing.card.answered && !persistentQuestion) {
    store.patchMessage(threadId, existing.id, { card: { ...existing.card, answered: "unavailable", dismissed: true } });
  }
  if (messageId) askMessageByRequest.delete(`${threadId}:${requestId}`);
  if (!persistentQuestion && !existing?.card?.answered) store.appendMessage(threadId, {
    role: "bot",
    kind: "activity",
    tool: { name: "Couldn't deliver that answer — the request is no longer open, so the action was not run", ok: false },
  });
}
