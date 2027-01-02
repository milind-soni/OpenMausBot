// What Copilot says went wrong: the failure that ends a turn, and the lines the chat shows beside one that goes on.
import type { SessionEvent } from "@microsoft/copilot-sdk";
import { copilotError, type BridgeError, type CopilotFailure } from "./sdk.ts";

type DataOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>["data"];
type Told = Pick<DataOf<"session.warning">, "message" | "remediation" | "url">;

/** Copilot names the step to take beside its message, not in it. */
const REMEDIES: Partial<Record<NonNullable<Told["remediation"]>, string>> = {
  sign_in: "Sign in to GitHub Copilot again in engine setup.",
  switch_account: "Sign in to GitHub Copilot with another account in engine setup.",
  rewind_conversation: "Start a new chat to go on without that message.",
};

const SWITCHED: Record<string, string> = {
  rate_limit_auto_switch: "the chosen model is rate limited",
  refusal_fallback: "the chosen model declined this request",
};

const CUT_SHORT: Record<string, string> = {
  length: "This reply was cut off because it reached the model's output limit.",
  content_filter: "GitHub Copilot's content filter stopped this reply.",
};

const REFUSED_ACCOUNT = new Set(["authentication", "authorization", "policy"]);

function told({ message, remediation, url }: Told): string {
  return [message.trim(), remediation && REMEDIES[remediation], url && !message.includes(url) ? url : undefined].filter(Boolean).join(" ");
}

function kindOf({ errorType, errorCode, message, remediation, statusCode }: DataOf<"session.error">): CopilotFailure {
  if (errorCode === "no_account" || /session was not created with authentication info/i.test(message)) return "signed_out";
  if (errorType === "quota" || (errorType === "rate_limit" && errorCode?.startsWith("user_"))) return "usage_limit";
  if (errorType === "rate_limit") return "rate_limit";
  if (!REFUSED_ACCOUNT.has(errorType)) return "other";
  return errorType === "authentication" || remediation === "sign_in" || statusCode === 401 ? "login_refused" : "account_refused";
}

/** A hook that failed, or a copy of the conversation that could not be saved, leaves the turn running. */
const isAside = (event: Extract<SessionEvent, { type: "session.error" }>) =>
  event.data.errorType === "hook" || (event.data.errorType === "persistence" && event.ephemeral === true);

/** The failure an event brings to the turn that sent `messageId`; null when it is not about that turn. While its
 * prompt is `unread`, Copilot may still be done with an earlier one, and may not have named this one yet. */
export function turnFailure(event: SessionEvent, messageId: string | undefined, unread: boolean): BridgeError | null {
  if (event.type === "session.error") {
    const of = event.data.originatingMessageId;
    if (isAside(event) || (unread && of && messageId && of !== messageId)) return null;
    const { retryAfterSeconds, statusCode } = event.data;
    return copilotError(kindOf(event.data), told(event.data), { ...(retryAfterSeconds ? { retryAfterSeconds } : {}), ...(statusCode ? { statusCode } : {}) });
  }
  if (event.type !== "session.warning") return null;
  const { warningType, originatingMessageId } = event.data;
  // Without room for its instructions and tools Copilot rests, and reports no error.
  if (warningType === "compaction_static_context_blocked") return copilotError("other", told(event.data));
  const ours = originatingMessageId && messageId ? originatingMessageId === messageId : unread;
  return warningType === "policy_blocked" && ours ? copilotError("policy", told(event.data)) : null;
}

/** A line for the chat about something that did not end the turn. */
export function chatNotice(event: SessionEvent, modelLabel: (id: string) => string): string | null {
  switch (event.type as string) {
    case "session.warning": return told((event as Extract<SessionEvent, { type: "session.warning" }>).data);
    case "assistant.turn_retry":
      // CLI 1.0.129 reports it; the SDK's types leave it out.
      return (event.data as { reason?: unknown }).reason === "rate_limit" ? "GitHub Copilot is limiting how fast requests can be sent." : null;
  }
  switch (event.type) {
    case "session.error": return isAside(event) ? told(event.data) : null;
    case "hook.end": {
      const { success, hookType, error } = event.data;
      return success ? null : `A GitHub Copilot ${hookType} hook${error?.source ? ` from ${error.source}` : ""} failed.`;
    }
    case "session.model_change": {
      const { cause, previousModel, newModel } = event.data;
      const why = cause && Object.hasOwn(SWITCHED, cause) ? SWITCHED[cause] : undefined;
      return why ? `GitHub Copilot switched${previousModel ? ` from ${modelLabel(previousModel)}` : ""} to ${modelLabel(newModel)} because ${why}.` : null;
    }
    case "assistant.usage":
      return CUT_SHORT[event.data.contentFilterTriggered ? "content_filter" : event.data.finishReason ?? ""] ?? null;
    default: return null;
  }
}
