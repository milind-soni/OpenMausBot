import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { OptionCardData } from "../shared/wire.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type RequestCardContext = Pick<OptionCardData, "commandAllowlist" | "allowKey" | "held" | "heldCode"> & {
  permission: boolean;
  guestDriven: boolean;
};

export function runtimeRequestCardFields(event: RequestOpened, context: RequestCardContext): OptionCardData {
  const { permission, guestDriven } = context;
  const questions = event.questions?.length ? event.questions : undefined;
  return {
    title: !permission ? "Your bot has a question" : event.approvalScope === "local-computer" ? "Local computer approval" : "Approval needed",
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

// A provider can reuse a request ID after a restart. Never apply an old banner to a new card.
export function matchesLiveDenial(
  messages: readonly { id: string; card?: OptionCardData }[], liveId: string | undefined,
  requestId: string, messageId: unknown, behavior: string,
): boolean {
  if (behavior !== "deny" || !liveId || liveId !== messageId) return false;
  const card = messages.find((message) => message.id === liveId)?.card;
  return card?.requestType === "permission" && card.requestId === requestId && !card.answered && !card.dismissed && !card.expired;
}
