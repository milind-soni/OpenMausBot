import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { OptionCardData } from "../shared/wire.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type RequestCardContext = Pick<OptionCardData, "commandAllowlist" | "allowKey" | "allowTurn" | "held" | "heldCode"> & {
  permission: boolean;
  guestDriven: boolean;
  /** The request is an ask-a-person tool: no grant may answer it, so the card offers no session or durable grant either. */
  asksAPerson?: boolean;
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
    allowKey: context.asksAPerson ? undefined : context.allowKey,
    // A guest's turn cannot leave a session or turn grant behind.
    allowSession: permission && event.allowSession && !event.requiresExplicitApproval && !guestDriven && !context.asksAPerson ? true : undefined,
    allowTurn: permission && context.allowTurn && !event.requiresExplicitApproval && !guestDriven && !context.asksAPerson ? true : undefined,
    held: context.held,
    heldCode: context.heldCode,
    approvalScope: event.approvalScope,
  };
}
